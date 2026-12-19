import { describe, expect, it } from "vitest";
import { classifyCliToolLogo, formatMcpServerName } from "../src/components/CliToolLogo";
import { CLI_TONES, cliToneForCommand, extractBashCommands, parseBashPlan } from "../src/lib/shell-commands";

describe("extractBashCommands static POSIX analyzer", () => {
	it("extracts deduplicated binary-level tool names from real chained commands while stripping cd, pipes, redirects, and quotes", () => {
		expect(
			extractBashCommands("cd /Users/minhuw/Code/tokenzhang.com && git status --short && git diff --stat && git diff src/styles/global.css"),
		).toEqual(["git"]);

		expect(
			extractBashCommands("cd /Users/minhuw/Code/tokenzhang.com && git diff -U1 src/styles/global.css | head -260; echo done"),
		).toEqual(["git"]);

		expect(
			extractBashCommands("cd /Users/minhuw/Code/tokenzhang.com && sed -n 529,536p src/components/HomePage.astro && curl -s http://127.0.0.1:4321/ | rg Zhishuai"),
		).toEqual(["sed", "curl", "rg"]);

		expect(
			extractBashCommands("cd /Users/minhuw/Code/tokenzhang.com && curl -s http://127.0.0.1:4321/ > /tmp/tz-en.html && rg -c 'is-self' /tmp/tz-en.html"),
		).toEqual(["curl", "rg"]);

		expect(
			extractBashCommands('cd /Users/minhuw/Code/tokenzhang.com && git commit -q -m "fix: a && b | c; echo nope"'),
		).toEqual(["git"]);
	});

	it("unwraps env vars, sudo/timeout wrappers, exec/uv runners, and python -m invocations down to the binary name", () => {
		expect(extractBashCommands("PIKA_PRICES=off cargo test --workspace")).toEqual(["cargo"]);
		expect(extractBashCommands("pnpm --filter @pika/web run typecheck")).toEqual(["pnpm"]);
		expect(extractBashCommands("pnpm --filter @pika/web exec vitest run tests/worklog-group.test.tsx")).toEqual(["vitest"]);
		expect(extractBashCommands("git -C /repo status && sudo timeout 30 wrangler deploy && gh pr view 12")).toEqual(["git", "wrangler", "gh"]);
		expect(extractBashCommands("python3 -m pytest -q tests/")).toEqual(["pytest"]);
		expect(extractBashCommands("uv run pytest -q")).toEqual(["pytest"]);
		expect(extractBashCommands("bash scripts/e2e.sh")).toEqual(["e2e.sh"]);
	});

	it("falls back cleanly when only a plumbing builtin or single cat/head command is present", () => {
		expect(extractBashCommands("echo hello world")).toEqual(["echo"]);
		expect(extractBashCommands("pwd")).toEqual(["pwd"]);
		expect(extractBashCommands("cat package.json")).toEqual(["cat"]);
	});

	it("skips heredoc bodies and fd redirections without inventing spurious commands", () => {
		expect(
			extractBashCommands("python3 - <<'PY'\nimport sys\nprint('hello')\nPY\nrg -n foo src/ 2>&1"),
		).toEqual(["python3", "rg"]);
		expect(
			extractBashCommands("cat <<-EOF > /tmp/out.txt\n\tline one\n\tEOF"),
		).toEqual(["cat"]);
	});

	it("handles compound Bash syntax (for/if/subshell), bash -c inline scripts, assignment command substitutions, and ignores commit-message $(cat <<EOF)", () => {
		expect(
			extractBashCommands('git commit -m "$(cat <<\'EOF\'\nfix: steady homepage panels\nEOF\n)"'),
		).toEqual(["git"]);
		expect(
			extractBashCommands('HTML=$(curl -s http://127.0.0.1:4321/) && printf "%s" "$HTML" | rg is-self'),
		).toEqual(["curl", "rg"]);
		expect(
			extractBashCommands('for f in src/*.ts; do rg "foo" "$f" | head -n 5; done'),
		).toEqual(["rg"]);
		expect(
			extractBashCommands("if git diff --quiet; then (cd apps/web && pnpm typecheck); else git status; fi"),
		).toEqual(["git", "pnpm"]);
		expect(
			extractBashCommands('bash -lc "cd /repo && pnpm --filter @pika/web exec vitest run"'),
		).toEqual(["vitest"]);
	});

	it("maps known CLI binaries & MCP servers (including -mcp/-server suffixes) to logos and canonical MCP names, falling back cleanly otherwise", () => {
		expect(classifyCliToolLogo("git")).toBe("git");
		expect(classifyCliToolLogo("gh")).toBe("github");
		expect(classifyCliToolLogo("github-mcp")).toBe("github");
		expect(classifyCliToolLogo("pnpm")).toBe("pnpm");
		expect(classifyCliToolLogo("cargo")).toBe("rust");
		expect(classifyCliToolLogo("python3.12")).toBe("python");
		expect(classifyCliToolLogo("curl")).toBe("curl");
		expect(classifyCliToolLogo("wrangler")).toBe("cloudflare");
		expect(classifyCliToolLogo("aws")).toBe("aws");
		expect(classifyCliToolLogo("gcal")).toBe("gcal");
		expect(classifyCliToolLogo("exa")).toBe("exa");
		expect(classifyCliToolLogo("sed")).toBeNull();
		expect(classifyCliToolLogo("rg")).toBeNull();
		expect(classifyCliToolLogo("custom_api")).toBeNull();

		expect(formatMcpServerName("github")).toBe("GitHub");
		expect(formatMcpServerName("github-mcp")).toBe("GitHub");
		expect(formatMcpServerName("gcal")).toBe("Google Calendar");
		expect(formatMcpServerName("google_drive")).toBe("Google Drive");
		expect(formatMcpServerName("postgres-server")).toBe("PostgreSQL");
		expect(formatMcpServerName("exa")).toBe("Exa");
		expect(formatMcpServerName("magpie_web_search")).toBe("Web Search");
		expect(formatMcpServerName("custom_api")).toBe("custom_api");

		const gitTone = cliToneForCommand("git");
		expect(CLI_TONES).toContain(gitTone);
		expect(cliToneForCommand("GIT")).toBe(gitTone);
		expect(new Set([cliToneForCommand("sed"), cliToneForCommand("curl"), cliToneForCommand("rg")]).size).toBe(3);
	});

	it("decomposes chained commands and pipelines into lossless structured steps while falling back to Raw for complex scripts", () => {
		const plan = parseBashPlan(
			"cd /Users/minhuw/Code/tokenzhang.com && sed -n 529,536p src/components/HomePage.astro && curl -s http://127.0.0.1:4321/ | rg Zhishuai",
		);
		expect(plan.structured).toBe(true);
		expect(plan.cwd).toBe("/Users/minhuw/Code/tokenzhang.com");
		expect(plan.steps).toHaveLength(2);
		expect(plan.steps[0]?.rawCommand).toBe("sed -n 529,536p src/components/HomePage.astro");
		expect(plan.steps[0]?.stages[0]).toMatchObject({
			binary: "sed",
			commandText: "sed",
			args: [
				{ text: "-n", kind: "flag" },
				{ text: "529,536p", kind: "plain" },
				{ text: "src/components/HomePage.astro", kind: "path", pathValue: "src/components/HomePage.astro" },
			],
		});
		expect(plan.steps[1]?.operator).toBe("&&");
		expect(plan.steps[1]?.rawCommand).toBe("curl -s http://127.0.0.1:4321/ | rg Zhishuai");
		expect(plan.steps[1]?.stages).toHaveLength(2);
		expect(plan.steps[1]?.stages[0]).toMatchObject({
			binary: "curl",
			commandText: "curl",
			args: [
				{ text: "-s", kind: "flag" },
				{ text: "http://127.0.0.1:4321/", kind: "url" },
			],
		});
		expect(plan.steps[1]?.stages[1]).toMatchObject({
			binary: "rg",
			commandText: "rg",
			pipeFrom: "|",
			args: [{ text: "Zhishuai", kind: "plain" }],
		});

		const scriptPathPlan = parseBashPlan("cd /repo && ./scripts/e2e.sh --fast");
		expect(scriptPathPlan.steps[0]?.stages[0]).toMatchObject({
			binary: "e2e.sh",
			commandText: "./scripts/e2e.sh",
		});

		const redirPlan = parseBashPlan(
			"cd /Users/minhuw/Code/tokenzhang.com && PIKA_PRICES=off curl -s http://127.0.0.1:4321/ > /tmp/tz-en.html && rg -c 'is-self' /tmp/tz-en.html",
		);
		expect(redirPlan.structured).toBe(true);
		expect(redirPlan.steps[0]?.stages[0]?.envs).toEqual(["PIKA_PRICES=off"]);
		expect(redirPlan.steps[0]?.stages[0]?.redirects).toEqual(["> /tmp/tz-en.html"]);
		expect(redirPlan.steps[1]?.stages[0]?.args[1]).toEqual({ text: "'is-self'", kind: "quote" });

		// Complex control flow and heredocs fall back cleanly to Raw (`structured: false`).
		expect(parseBashPlan("for f in *.ts; do rg foo $f; done").structured).toBe(false);
		expect(parseBashPlan("cat <<'EOF'\nhello\nEOF").structured).toBe(false);
	});
});
