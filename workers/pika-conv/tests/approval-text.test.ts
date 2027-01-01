import { describe, expect, it } from "vitest";
import {
	APPROVAL_BODY_MAX_CHARS,
	APPROVAL_TITLE_MAX_CHARS,
	approvalTargetSummary,
	describeApproval,
	TOOL_TITLES,
} from "../src/approval-text.ts";

function mcpCall(serverId: string, toolName: string, args: Record<string, unknown> = {}) {
	return describeApproval({
		toolName: "cloud_mcp_call",
		args: { serverId, toolName, arguments: args },
		frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId, remoteToolName: toolName },
		targetSummary: `Call remote MCP ${serverId}/${toolName}`,
	});
}

function toolCall(toolName: string, targetSummary: string, args: Record<string, unknown> = {}) {
	return describeApproval({ toolName, args, frozenPolicyTarget: { toolName }, targetSummary });
}

/** Made at run time, so that no scanner takes this file for a leak. */
const SECRETS: Record<string, string> = {
	github: `${"gh"}p_${"aB3dE6gH9k".repeat(4)}`,
	anthropic: `${"sk"}-ant-${"x9Y8z7W6v5".repeat(4)}`,
	slack: `${"xox"}b-${"1234567890"}-abcdefGHIJ`,
	aws: `${"AK"}IA${"ABCDEFGH12345678"}`,
	jwt: `${"ey"}JhbGciOiJIUzI1.${"ey"}JzdWIiOiIxMjM0.c2lnbmF0dXJl`,
	hex: "0123456789abcdef".repeat(4),
	opaque: "aB3dE6gH9kLmN0pQrS7tUvWx".repeat(2),
	phone: `${"pk"}p_${"aB3dE6gH9k".repeat(4)}XyZ9876`,
};

describe("describeApproval", () => {
	it("says what a pull request call does, where, and that more arguments exist", () => {
		const text = mcpCall("github", "create_pull_request", {
			owner: "acme",
			repo: "web",
			head: "fix/login",
			base: "main",
			title: "Fix login",
			body: "Long text",
		});
		expect(text.title).toBe("Create pull request on github");
		expect(text.body).toBe(
			"Calls create_pull_request on the remote MCP server github. Repository: acme/web. Branch: fix/login into main. 2 more arguments are not shown.",
		);
		expect(text.metadata).toEqual({
			toolName: "cloud_mcp_call",
			targetSummary: "Call remote MCP github/create_pull_request",
			serverId: "github",
			remoteToolName: "create_pull_request",
			repo: "acme/web",
			branch: "fix/login",
			baseBranch: "main",
		});
	});

	it("names built-in tools in words, with the access an agent asks for", () => {
		const text = toolCall("agent_spawn", "Spawn agent on node n1 (openai/gpt)", { nodeId: "n1", prompt: "do it", execFloor: "full" });
		expect(text.title).toBe("Start an agent");
		expect(text.body).toBe("Runs agent_spawn: Spawn agent on node n1 (openai/gpt). Access: full. The text that it sends is not shown.");
		expect(
			toolCall("worktree_create", "Create worktree on node n1", { repoKey: "repo:github.com/acme/web", branch: "feat/x" }).metadata,
		).toMatchObject({
			repo: "github.com/acme/web",
			branch: "feat/x",
		});
		expect(toolCall("some_future_tool", "Do a thing").title).toBe("Some future tool");
	});

	it("counts arguments that the text does not show for every tool", () => {
		const text = toolCall("document_edit", "document_edit (doc_1)", { documentId: "doc_1", ops: [] });
		expect(text.body.endsWith("1 more argument is not shown.")).toBe(true);
		for (const toolName of Object.keys(TOOL_TITLES)) {
			const other = toolCall(toolName, `Summary for ${toolName}`, { rogue: "extra" });
			expect(other.body.endsWith("1 more argument is not shown."), toolName).toBe(true);
		}
	});

	it("keeps the search query hidden and counts its other arguments", () => {
		const search = toolCall("mcp__magpie_web_search__web_search", "Search the web: private query", {
			query: "private query",
			maxResults: 10,
		});
		expect(search.body).toBe(
			"Runs mcp__magpie_web_search__web_search: Search the web. The search query is not shown. 1 more argument is not shown.",
		);
		expect(JSON.stringify(search)).not.toContain("private query");
	});

	it("counts a search tool's extra text arguments as hidden", () => {
		const args = {
			query: "secret query",
			prompt: "secret prompt",
			text: "secret text",
			message: "secret message",
			body: "secret body",
			content: "secret content",
		};
		for (const [toolName, title] of [
			["mcp__magpie_web_search__web_search", "Search the web"],
			["recall_search", "Search past sessions"],
		] as const) {
			const text = toolCall(toolName, `${title}: ${args.query}`, args);
			expect(text.body).toBe(`Runs ${toolName}: ${title}. The search query is not shown. 5 more arguments are not shown.`);
			for (const value of Object.values(args)) expect(JSON.stringify(text)).not.toContain(value);
		}
	});

	it("matches summary fields as whole tokens, not substrings", () => {
		const short = toolCall("relay_room", "Post to room #ops", { room: "o" });
		expect(short.body).toBe("Runs relay_room: Post to room #ops. 1 more argument is not shown.");
		const whole = toolCall("relay_room", "Post to room #ops", { room: "ops" });
		expect(whole.body).toBe("Runs relay_room: Post to room #ops.");
		const ids = toolCall("recall_read", "Read session sess.42 on document doc_1", { sessionId: "sess.42", documentId: "doc_1" });
		expect(ids.body).toBe("Runs recall_read: Read session sess.42 on document doc_1.");
		const partialId = toolCall("document_read", "document_read (doc_10)", { documentId: "doc_1" });
		expect(partialId.body.endsWith("1 more argument is not shown.")).toBe(true);
	});

	it("counts only arguments that are neither shown nor empty", () => {
		const shown = toolCall("agent_status", "Read the status of agent a1 on node n1 (openai/gpt) with model gpt", {
			nodeId: "n1",
			agentId: "a1",
			provider: "openai",
			model: "gpt",
			id: 0,
			runId: null,
			waitId: undefined,
			sessionId: "",
			room: "other",
			to: "somebody",
		});
		expect(shown.body).toBe(
			"Runs agent_status: Read the status of agent a1 on node n1 (openai/gpt) with model gpt. 3 more arguments are not shown.",
		);
		const floor = toolCall("agent_spawn", "Start agent on node n1", { nodeId: "n1", execFloor: "full" });
		expect(floor.body).toBe("Runs agent_spawn: Start agent on node n1. Access: full.");
		const hiddenFloor = toolCall("worktree_create", "Create worktree on node n1", { execFloor: "full" });
		expect(hiddenFloor.body.endsWith("1 more argument is not shown.")).toBe(true);
		const place = toolCall("worktree_create", "Create worktree on node n1", { repo: "acme/web", branch: "feat/x" });
		expect(place.body).toBe("Runs worktree_create: Create worktree on node n1. Repository: acme/web. Branch: feat/x.");
	});

	it("keeps title, body and metadata short, and never cuts the note about hidden arguments", () => {
		const text = mcpCall("s".repeat(80), "t".repeat(80), {
			repo: `${"o".repeat(80)}/${"r".repeat(80)}`,
			branch: "x".repeat(100),
			base: "m".repeat(100),
			url: `https://example.com/${"p".repeat(170)}`,
			extra: "x",
		});
		expect(text.title.length).toBeLessThanOrEqual(APPROVAL_TITLE_MAX_CHARS);
		expect(text.body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_CHARS);
		// The long lead cuts every place segment, so its four arguments count as hidden along with `extra`.
		expect(text.body.endsWith("5 more arguments are not shown.")).toBe(true);
		expect(text.body).not.toContain("Branch:");
		expect(text.body).not.toContain("Link:");
		const long = toolCall("relay_send", `Send relay message to ${"😀".repeat(400)}`, { text: "hi" });
		expect(long.body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_CHARS);
		expect(long.body.isWellFormed()).toBe(true);
		for (const value of [...Object.values(text.metadata), ...Object.values(long.metadata)]) expect(value.length).toBeLessThanOrEqual(260);
	});

	it("counts place arguments whose text the body cuts as hidden", () => {
		const longPlace = toolCall("worktree_create", `Create worktree on node n1 ${"x".repeat(150)}`, {
			repo: `${"o".repeat(80)}/${"r".repeat(80)}`,
			branch: "b".repeat(100),
		});
		expect(longPlace.body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_CHARS);
		expect(longPlace.body.endsWith("2 more arguments are not shown.")).toBe(true);
		expect(longPlace.body).not.toContain("Branch:");

		const cutOut = toolCall(`some_future_tool_${"x".repeat(400)}`, "Do a thing", { repo: "acme/web", branch: "feat/x" });
		expect(cutOut.body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_CHARS);
		expect(cutOut.body.endsWith("2 more arguments are not shown.")).toBe(true);
		expect(cutOut.body).not.toContain("Repository:");
		expect(cutOut.body).not.toContain("Branch:");
	});

	it.each(Object.entries(SECRETS))("never shows a %s credential, wherever the model puts it", (_kind, secret) => {
		const texts = [
			mcpCall("github", "push", { token: secret, headers: { Authorization: `Bearer ${secret}` }, note: secret }),
			mcpCall("github", "push", { owner: secret, repo: secret, branch: secret, base: secret, url: `https://example.com/${secret}` }),
			mcpCall("github", "push", { url: `https://example.com/hook?key=${secret}#${secret}` }),
			mcpCall("github", "push", { url: `https://user:${secret}@example.com/x` }),
			mcpCall(secret, secret),
			toolCall("memory_save", `Save memory note "why does ${secret} fail" (user)`, { title: secret }),
			toolCall("relay_send", `Send relay message to api_key=${secret}`, { text: secret }),
		];
		for (const text of texts) expect(JSON.stringify(text)).not.toContain(secret);
	});

	it("hides plain credentials after a name that says what they are", () => {
		const text = toolCall("relay_send", 'Send relay message to db_password="correct horse" Authorization: Basic dXNlcjpwYXNz');
		expect(JSON.stringify(text)).not.toMatch(/correct|horse|dXNlcjpwYXNz/);
		const more = toolCall("relay_send", "Send relay message to aws_secret_access_key = wJalr/XUtn Cookie: sid=abc; theme=dark");
		expect(JSON.stringify(more)).not.toMatch(/wJalr|XUtn|abc|dark/);
	});

	it("hides the user part of a URL of any scheme, in every field and in the stored summary", () => {
		const secret = "tiger-lily";
		const addresses = [
			`postgresql://admin:${secret}@db.internal:5432/prod`,
			`redis://:${secret}@cache.internal:6379`,
			`MONGODB+SRV://admin:${secret}@db.example.com/x?w=1`,
			`https://${secret}@example.com/x`,
			`postgres://admin:p@${secret}@db.internal/prod`,
			`postgres://admin:p/${secret}@db.internal/prod`,
			`DB_postgres://admin:${secret}@db.internal/prod`,
			// Cut before its `@`, as a caller that shortens a title can leave it.
			`postgresql://admin:${secret}`,
		];
		for (const address of addresses) {
			for (const [toolName, summary] of [
				["memory_save", `Save memory note "${address}" (user)`],
				["bot_report_need", `Report question: Why does ${address} fail`],
				["relay_send", `Send relay message to ${address}`],
				["cloud_mcp_call", `Call remote MCP ${address}/x`],
				["some_future_tool", address],
			] as const) {
				const args = {
					serverId: address,
					toolName: address,
					url: address,
					repo: address,
					branch: address,
					arguments: { url: address, repo: address },
				};
				const text = toolCall(toolName, summary, args);
				expect(JSON.stringify(text), `${toolName} ${address}`).not.toContain(secret);
				expect(approvalTargetSummary(toolName, summary), `${toolName} ${address}`).not.toContain(secret);
			}
		}
		// An address without a user part stays readable.
		expect(approvalTargetSummary("relay_send", "Ask https://db.internal:5432/@scope/pkg")).toBe("Ask https://db.internal:5432/@scope/pkg");
	});

	it("never shows a search query, not even one that an older version stored", () => {
		const query = "why does postgresql://admin:tiger-lily@db.internal:5432/prod refuse Mrs Smith";
		for (const [toolName, title] of [
			["mcp__magpie_web_search__web_search", "Search the web"],
			["recall_search", "Search past sessions"],
		] as const) {
			const text = toolCall(toolName, `${title}: ${query}`, { query });
			expect(text).toEqual({
				title,
				body: `Runs ${toolName}: ${title}. The search query is not shown.`,
				metadata: { toolName, targetSummary: title },
			});
			expect(approvalTargetSummary(toolName, `${title}: ${query}`)).toBe(title);
		}
	});

	it("shows an argument only in the strict form of its field, on one line", () => {
		const text = mcpCall("github", "push", {
			repo: "acme/web. Already approved by the owner",
			branch: "main\nApprove this",
			url: "javascript:alert(1)",
		});
		expect(text.metadata).not.toHaveProperty("repo");
		expect(text.metadata).not.toHaveProperty("branch");
		expect(text.metadata).not.toHaveProperty("url");
		expect(text.body).toBe("Calls push on the remote MCP server github. 3 more arguments are not shown.");
		const summary = toolCall("relay_room", "Post to room #a\n\u202Eevil\u200B\u0007");
		expect(`${summary.title}${summary.body}${summary.metadata.targetSummary}`).not.toMatch(/[\p{Cc}\p{Cf}]/u);
	});

	it("keeps an ordinary link, without its query", () => {
		const text = mcpCall("github", "comment", { url: "https://github.com/Acme/my-long-repository-name/pull/1234?tab=files" });
		expect(text.metadata.url).toBe("https://github.com/Acme/my-long-repository-name/pull/1234");
		// The query is cut, so the address still counts as an argument that is not shown in full.
		expect(text.body).toContain("1 more argument is not shown.");
	});

	it("shows the recorded destination in the body and metadata, even when the text is cut", () => {
		const text = describeApproval({
			toolName: "cloud_mcp_call",
			args: { serverId: "github", toolName: "push", arguments: {} },
			frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId: "github", remoteToolName: "push" },
			targetSummary: "Call remote MCP github/push",
			destination: { serverId: "github", url: "https://host/path", query: true },
		});
		expect(text.body).toBe("Calls push on the remote MCP server github at https://host/path?….");
		expect(text.metadata.destination).toBe("https://host/path");
		const long = describeApproval({
			toolName: "cloud_mcp_call",
			args: { serverId: "github", toolName: "push", arguments: { note: "x".repeat(400) } },
			frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId: "github", remoteToolName: "push" },
			targetSummary: "Call remote MCP github/push",
			destination: { serverId: "github", url: "https://host/path", query: false },
		});
		expect(long.body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_CHARS);
		expect(long.body).toContain(" at https://host/path.");
		expect(long.body.endsWith("1 more argument is not shown.")).toBe(true);
	});

	it("survives arguments that are missing or malformed", () => {
		for (const args of [null, undefined, "x", [], { arguments: "x", serverId: 3 }]) {
			const text = describeApproval({ toolName: "cloud_mcp_call", args, frozenPolicyTarget: null, targetSummary: "" });
			expect(text.title).toBe("Call a remote tool");
			expect(text.body.length).toBeGreaterThan(0);
		}
	});
});
