import { useCallback, useMemo, useState } from "react";
import { CliToolLogo, classifyCliToolLogo, formatMcpServerName } from "../components/CliToolLogo";
import { MarkdownFileOpenerContext, type MarkdownFileTarget } from "../components/Markdown";
import { cn, Pressable } from "../components/ui";
import { cliToneForCommand } from "../lib/shell-commands";
import type { AgentAttachEntry } from "../nodes/contract";
import {
	groupTranscriptEntries,
	stripCwdPrefix,
	type WorklogBlock,
	WorklogGroupView,
	type WorklogLayout,
} from "../nodes/workspace/WorklogGroup";

const SAMPLE_CWD = "/Users/minhuw/Code/tokenzhang.com";
const noop = () => {};

function buildSampleWorklogBlock(): WorklogBlock {
	const t0 = Date.parse("2026-12-18T15:30:00.000Z");
	const ts = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
	const entries: AgentAttachEntry[] = [
		{
			type: "message",
			id: "wl-a1",
			timestamp: ts(0),
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tc-edit-1",
						name: "edit",
						arguments: {
							path: "AGENTS.md",
							oldText: "- Keep `papers/.manifest.json` updated.",
							newText: "- Keep `papers/.manifest.json` synced via `pnpm sync-papers`.",
						},
					},
					{
						type: "toolCall",
						id: "tc-edit-2",
						name: "edit",
						arguments: {
							path: "AGENTS.md",
							oldText: "- Run `pnpm build` before deploy.",
							newText: "- Run `pnpm check && pnpm build` before deploy.",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr1",
			timestamp: ts(4),
			message: {
				role: "toolResult",
				toolCallId: "tc-edit-1",
				toolName: "edit",
				isError: false,
				durationMs: 4,
				content: [{ type: "text", text: "Updated AGENTS.md" }],
			},
		},
		{
			type: "message",
			id: "wl-tr2",
			timestamp: ts(7),
			message: {
				role: "toolResult",
				toolCallId: "tc-edit-2",
				toolName: "edit",
				isError: false,
				durationMs: 3,
				content: [{ type: "text", text: "Updated AGENTS.md" }],
			},
		},
		{
			type: "message",
			id: "wl-a2",
			timestamp: ts(100),
			message: {
				role: "assistant",
				thinkingDurationMs: 1200,
				content: [
					{
						type: "thinking",
						thinking:
							"F2 has finished and its changes have landed uncommitted in the main checkout. Next I'll check worker status, lint AGENTS.md, and inspect `git diff`.",
					},
					{ type: "toolCall", id: "tc-w1", name: "worker", arguments: { action: "status" } },
					{ type: "toolCall", id: "tc-lint", name: "agents_md_lint", arguments: {} },
					{
						type: "toolCall",
						id: "tc-bash-1",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && git status --short && git diff --stat && git diff src/styles/global.css` },
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr3",
			timestamp: ts(169),
			message: {
				role: "toolResult",
				toolCallId: "tc-w1",
				toolName: "worker",
				isError: false,
				durationMs: 69,
				content: [{ type: "text", text: "F2 done · F3 running" }],
			},
		},
		{
			type: "message",
			id: "wl-tr4",
			timestamp: ts(238),
			message: {
				role: "toolResult",
				toolCallId: "tc-lint",
				toolName: "agents_md_lint",
				isError: false,
				durationMs: 69,
				content: [{ type: "text", text: "AGENTS.md: no findings" }],
			},
		},
		{
			type: "message",
			id: "wl-tr5",
			timestamp: ts(393),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-1",
				toolName: "bash",
				isError: false,
				durationMs: 155,
				content: [{ type: "text", text: " M src/styles/global.css\n M src/components/HomePage.astro" }],
			},
		},
		{
			type: "message",
			id: "wl-a3",
			timestamp: ts(500),
			message: {
				role: "assistant",
				thinkingDurationMs: 840,
				content: [
					{
						type: "thinking",
						thinking:
							"**Check global.css diff**\nThe AGENTS.md lint flag is a false positive: `papers/.manifest.json` is an R2 object key. Checking global.css diff next.",
					},
					{
						type: "toolCall",
						id: "tc-bash-2",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && git diff -U1 src/styles/global.css | head -260; echo done` },
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr6",
			timestamp: ts(656),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-2",
				toolName: "bash",
				isError: false,
				durationMs: 156,
				details: { truncation: { truncated: true, totalLines: 142, outputLines: 28 }, fullOutputPath: "/tmp/pika-diff-global-css.log" },
				content: [
					{
						type: "text",
						text: [
							"diff --git a/src/styles/global.css b/src/styles/global.css",
							"index 9b3a10c..d41e7a8 100644",
							"--- a/src/styles/global.css",
							"+++ b/src/styles/global.css",
							"@@ -118,6 +118,9 @@ .hero-card {",
							"   display: flex;",
							"   flex-direction: column;",
							"+  min-height: 0;",
							"+  contain: layout style;",
							" }",
							"@@ -212,5 +215,7 @@ .pub-filter-bar {",
							"   display: flex;",
							"   gap: 8px;",
							"-  overflow-x: visible;",
							"+  overflow-x: auto;",
							"+  scrollbar-width: none;",
							" }",
							"@@ -270,4 +275,7 @@ .top-bar {",
							"   position: sticky;",
							"   top: 0;",
							"+  background: rgb(255 255 255 / 0.82);",
							"+  backdrop-filter: blur(12px);",
							"+  border-bottom: 1px solid var(--line);",
							" }",
							"@@ -340,3 +348,4 @@ @media (max-width: 640px) {",
							"   .hero-link { position: static; }",
							"+  .tab-bar { height: 40px; }",
							"done",
						].join("\n"),
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-a4",
			timestamp: ts(800),
			message: {
				role: "assistant",
				thinkingDurationMs: 620,
				content: [
					{
						type: "thinking",
						thinking:
							"Next I'm checking F2's global.css changes: a hero link set to static positioning under mobile layout, and verifying author name escaping.",
					},
					{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: `${SAMPLE_CWD}/src/utils/author.ts` } },
					{
						type: "toolCall",
						id: "tc-edit-3",
						name: "edit",
						arguments: {
							path: `${SAMPLE_CWD}/src/components/HomePage.astro`,
							oldText: "const displayAuthor = name.replace(/\\s+/g, ' ');\nconst highlight = displayAuthor === SELF_NAME;",
							newText:
								"const displayAuthor = name.replace(/\\u00a0/g, ' ').trim();\nconst isSelf = displayAuthor === SELF_NAME;\nconst highlight = isSelf && showAccent;",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr7",
			timestamp: ts(803),
			message: {
				role: "toolResult",
				toolCallId: "tc-read",
				toolName: "read",
				isError: false,
				durationMs: 3,
				content: [
					{
						type: "text",
						text: "export const SELF_NAME = 'Zhishuai Zhang';\nexport function normalize(n: string) {\n  return n.replace(/\\u00a0/g, ' ');\n}\n// 5\n// 6\n// 7\n// 8",
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr8",
			timestamp: ts(808),
			message: {
				role: "toolResult",
				toolCallId: "tc-edit-3",
				toolName: "edit",
				isError: false,
				durationMs: 5,
				content: [{ type: "text", text: "Replaced 1 block" }],
			},
		},
		{
			type: "message",
			id: "wl-a5",
			timestamp: ts(900),
			message: {
				role: "assistant",
				thinkingDurationMs: 910,
				content: [
					{
						type: "thinking",
						thinking: "I'm double-checking the escaping on the `Zhishuai` name and the space replacement in the live rendered HTML.",
					},
					{
						type: "toolCall",
						id: "tc-bash-3",
						name: "bash",
						arguments: {
							command: `cd ${SAMPLE_CWD} && sed -n 529,536p src/components/HomePage.astro && curl -s http://127.0.0.1:4321/ | rg Zhishuai`,
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr9",
			timestamp: ts(6900),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-3",
				toolName: "bash",
				isError: false,
				durationMs: 6000,
				content: [{ type: "text", text: "Matched 4 occurrences" }],
			},
		},
		{
			type: "message",
			id: "wl-a6",
			timestamp: ts(7000),
			message: {
				role: "assistant",
				thinkingDurationMs: 530,
				content: [
					{
						type: "thinking",
						thinking:
							"Line 534 shows a non-breaking space in the rendered patent inventor list; fetching `/tz-en.html` to verify self-highlight markup.",
					},
					{
						type: "toolCall",
						id: "tc-bash-4",
						name: "bash",
						arguments: {
							command: `cd ${SAMPLE_CWD} && curl -s http://127.0.0.1:4321/ > /tmp/tz-en.html && rg -c 'is-self' /tmp/tz-en.html`,
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr10",
			timestamp: ts(7284),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-4",
				toolName: "bash",
				isError: false,
				durationMs: 284,
				content: [{ type: "text", text: "12" }],
			},
		},
		{
			type: "message",
			id: "wl-a7",
			timestamp: ts(7350),
			message: {
				role: "assistant",
				thinkingDurationMs: 480,
				content: [
					{
						type: "thinking",
						thinking:
							"I've confirmed the patent inventor names now use non-breaking spaces consistently, so committing the verified homepage fixes.",
					},
					{
						type: "toolCall",
						id: "tc-bash-5",
						name: "bash",
						arguments: {
							command: `cd ${SAMPLE_CWD} && git add src/styles/global.css src/components/PubList.astro src/components/HomePage.astro`,
						},
					},
					{
						type: "toolCall",
						id: "tc-bash-6",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && git commit -q -m "fix: steady homepage panels and patent self-highlight"` },
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr11",
			timestamp: ts(7546),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-5",
				toolName: "bash",
				isError: false,
				durationMs: 196,
				content: [{ type: "text", text: "" }],
			},
		},
		{
			type: "message",
			id: "wl-tr12",
			timestamp: ts(7777),
			message: {
				role: "toolResult",
				toolCallId: "tc-bash-6",
				toolName: "bash",
				isError: false,
				durationMs: 231,
				content: [{ type: "text", text: "[main a81c4f2] fix: steady homepage panels" }],
			},
		},
		{
			type: "message",
			id: "wl-a8",
			timestamp: ts(7850),
			message: {
				role: "assistant",
				thinkingDurationMs: 710,
				content: [
					{ type: "thinking", thinking: "Now I'm setting up the analytics polish task, spawning a fresh worktree from the base commit." },
					{ type: "toolCall", id: "tc-b1", name: "board", arguments: { action: "update", cardId: "c8", status: "done" } },
					{
						type: "toolCall",
						id: "tc-b2",
						name: "board",
						arguments: { action: "add", title: "Fix F5: /analytics approved extras (gridlines, touch/keyboard readout, visitor wording)" },
					},
					{
						type: "toolCall",
						id: "tc-w2",
						name: "worker",
						arguments: { action: "spawn", description: "F5 analytics polish", isolation: "worktree" },
					},
					{
						type: "toolCall",
						id: "tc-mcp-1",
						name: "mcp__github__list_prs",
						arguments: {
							repo: "minhuw/tokenzhang.com",
							state: "open",
							labels: ["ui", "analytics"],
							limit: 10,
						},
					},
					{
						type: "toolCall",
						id: "tc-mcp-2",
						name: "mcp__linear__create_issue",
						arguments: {
							team: "WEB",
							title: "Track F5 analytics extras",
							priority: 2,
							labels: ["analytics", "polish"],
							description:
								"Follow up on approved /analytics chart extras:\n- gridlines & touch/keyboard readout\n- visitor wording alignment",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr13",
			timestamp: ts(7855),
			message: {
				role: "toolResult",
				toolCallId: "tc-b1",
				toolName: "board",
				isError: false,
				durationMs: 5,
				content: [{ type: "text", text: "Marked c8 done" }],
			},
		},
		{
			type: "message",
			id: "wl-tr14",
			timestamp: ts(7857),
			message: {
				role: "toolResult",
				toolCallId: "tc-b2",
				toolName: "board",
				isError: false,
				durationMs: 2,
				content: [{ type: "text", text: "Created card c9" }],
			},
		},
		{
			type: "message",
			id: "wl-tr15",
			timestamp: ts(8155),
			message: {
				role: "toolResult",
				toolCallId: "tc-w2",
				toolName: "worker",
				isError: false,
				durationMs: 298,
				content: [{ type: "text", text: "Started background worker w-11" }],
			},
		},
		{
			type: "message",
			id: "wl-tr16",
			timestamp: ts(8335),
			message: {
				role: "toolResult",
				toolCallId: "tc-mcp-1",
				toolName: "mcp__github__list_prs",
				isError: false,
				durationMs: 180,
				content: [
					{
						type: "text",
						text: JSON.stringify([
							{
								number: 42,
								title: "fix: steady homepage panels and patent self-highlight",
								state: "open",
								draft: false,
								author: "minhuw",
								url: "https://github.com/minhuw/tokenzhang.com/pull/42",
							},
							{
								number: 41,
								title: "feat(analytics): add touch & keyboard chart readout",
								state: "open",
								draft: true,
								author: "minhuw",
								url: "https://github.com/minhuw/tokenzhang.com/pull/41",
							},
							{
								number: 39,
								title: "chore(ci): cache Astro build artifacts",
								state: "open",
								draft: false,
								author: "dependabot",
								url: "https://github.com/minhuw/tokenzhang.com/pull/39",
							},
						]),
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr17",
			timestamp: ts(8575),
			message: {
				role: "toolResult",
				toolCallId: "tc-mcp-2",
				toolName: "mcp__linear__create_issue",
				isError: false,
				durationMs: 240,
				content: [
					{
						type: "text",
						text: '{"id":"WEB-108","state":"Todo","priority":2,"url":"https://linear.app/tokenzhang/issue/WEB-108"}',
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-a9",
			timestamp: ts(8620),
			message: {
				role: "assistant",
				thinkingDurationMs: 390,
				content: [
					{ type: "thinking", thinking: "I'm now writing the reply in Chinese, starting by confirming the user's four answers." },
					{
						type: "toolCall",
						id: "tc-mcp-3",
						name: "mcp__exa__web_search_exa",
						arguments: {
							query: "astro backdrop-filter safari mobile sticky header",
							numResults: 3,
							includeDomains: ["developer.mozilla.org", "webkit.org", "docs.astro.build"],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "wl-tr18",
			timestamp: ts(8940),
			message: {
				role: "toolResult",
				toolCallId: "tc-mcp-3",
				toolName: "mcp__exa__web_search_exa",
				isError: false,
				durationMs: 320,
				content: [
					{
						type: "text",
						text: [
							"1. [MDN Web Docs — backdrop-filter](https://developer.mozilla.org/en-US/docs/Web/CSS/backdrop-filter)",
							"   Requires -webkit-backdrop-filter and an explicit stacking context on iOS Safari sticky containers.",
							"2. [WebKit Bugzilla — position: sticky with backdrop-filter](https://bugs.webkit.org/show_bug.cgi?id=227195)",
							"   Avoid overflow: hidden on ancestors when compositing sticky translucent headers.",
							"3. [Astro Docs — Styling & CSS](https://docs.astro.build/en/guides/styling/)",
							"   Scoped component styles and global CSS layering conventions in Astro.",
						].join("\n"),
					},
				],
			},
		},
	];
	const block = groupTranscriptEntries(entries).find((item): item is WorklogBlock => item.kind === "worklog");
	if (!block) throw new Error("Expected sample WorklogBlock");
	return block;
}

const VARIANTS: readonly { id: WorklogLayout; badge: string; title: string; subtitle: string }[] = [
	{
		id: "flat",
		badge: "1",
		title: "Flat Paced · 同级平铺",
		subtitle: "零虚假父子缩进：Thought、本地 Tool 与 MCP 严格对齐同一左轴与统一行距，按图标和色系清晰区分。",
	},
	{
		id: "grouped",
		badge: "2",
		title: "Flat + Smart Bundles · 同级平铺 + 同类聚合",
		subtitle: "同样零思考嵌套，仅把连续 2+ 条同类工具收拢（2 edits / 3 checks / 2 commands），真实父子关系清晰干净。",
	},
	{
		id: "actions",
		badge: "3",
		title: "Actions First · 行动为主线 + 思考按需显隐",
		subtitle: "默认只展示实质操作与聚合（10 行看完 15 个工具），顶部一键 Show thoughts 按时间序插入全部思考旁白。",
	},
];

type PreviewScope = "all" | WorklogLayout;

const SCOPE_OPTIONS: readonly { id: PreviewScope; label: string }[] = [
	{ id: "all", label: "All 3" },
	{ id: "flat", label: "1 · Flat Paced" },
	{ id: "grouped", label: "2 · Smart Bundles" },
	{ id: "actions", label: "3 · Actions First" },
];

const CLI_BINARY_SHOWCASE = [
	"git",
	"gh",
	"glab",
	"pnpm",
	"npm",
	"yarn",
	"bun",
	"node",
	"deno",
	"cargo",
	"python3",
	"pytest",
	"vitest",
	"vite",
	"tsc",
	"biome",
	"eslint",
	"prettier",
	"turbo",
	"next",
	"astro",
	"electron",
	"go",
	"java",
	"ruby",
	"php",
	"swift",
	"zig",
	"flutter",
	"docker",
	"kubectl",
	"wrangler",
	"terraform",
	"aws",
	"gcloud",
	"az",
	"flyctl",
	"netlify",
	"firebase",
	"nginx",
	"caddy",
	"tailscale",
	"curl",
	"sqlite3",
	"redis-cli",
	"mongosh",
	"prisma",
	"ffmpeg",
	"ollama",
	"hf",
	"brew",
	"playwright",
	"sed",
	"rg",
	"jq",
	"awk",
	"e2e.sh",
] as const;

const MCP_SERVER_SHOWCASE = [
	"github",
	"gitlab",
	"linear",
	"notion",
	"figma",
	"slack",
	"supabase",
	"vercel",
	"stripe",
	"sentry",
	"jira",
	"confluence",
	"gdrive",
	"gmail",
	"gcal",
	"gdocs",
	"gsheets",
	"gslides",
	"posthog",
	"datadog",
	"grafana",
	"exa",
	"firecrawl",
	"brave",
	"context7",
	"postgres",
	"cloudflare",
	"custom_api",
] as const;

export function WorklogVariantsPreview() {
	const [scope, setScope] = useState<PreviewScope>("all");
	const [lastOpened, setLastOpened] = useState<MarkdownFileTarget | null>(null);
	const handleOpenFile = useCallback((target: MarkdownFileTarget) => {
		setLastOpened(target);
	}, []);
	const sampleBlock = useMemo(() => buildSampleWorklogBlock(), []);
	const visibleVariants = scope === "all" ? VARIANTS : VARIANTS.filter((v) => v.id === scope);

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-page text-ink" data-worklog-variants-preview="">
			<div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
				<div className="flex min-w-0 items-center gap-3">
					<h1 className="truncate text-ui font-semibold text-ink">Worklog List Variants (15-tool real fixture)</h1>
					{lastOpened && (
						<span
							className="inline-flex min-w-0 items-center gap-1.5 rounded-xs bg-soft px-2 py-0.5 font-mono text-meta text-blue"
							data-worklog-preview-opened=""
						>
							<span className="truncate">
								Open editor → {stripCwdPrefix(lastOpened.path, SAMPLE_CWD)}
								{lastOpened.line !== undefined ? `:${lastOpened.line}` : ""}
							</span>
						</span>
					)}
				</div>
				<div
					className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-sidebar p-0.5"
					role="group"
					aria-label="Worklog variant view"
				>
					{SCOPE_OPTIONS.map((opt) => (
						<Pressable
							key={opt.id}
							type="button"
							onClick={() => setScope(opt.id)}
							aria-pressed={scope === opt.id}
							data-worklog-preview-scope={opt.id}
							className={cn(
								"h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
								scope === opt.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
							)}
						>
							{opt.label}
						</Pressable>
					))}
				</div>
			</div>

			<MarkdownFileOpenerContext.Provider value={handleOpenFile}>
				<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 select-text">
					<div className={cn("mx-auto grid gap-5", scope === "all" ? "max-w-[1440px] lg:grid-cols-3" : "max-w-[780px] grid-cols-1")}>
						{visibleVariants.map((variant) => (
							<section
								key={variant.id}
								data-worklog-variant-card={variant.id}
								className="flex min-w-0 flex-col overflow-hidden rounded-sm border border-line bg-page"
							>
								<header className="border-b border-line/80 bg-sidebar/70 px-3.5 py-2.5">
									<div className="flex items-center gap-2">
										<span className="inline-flex size-5 shrink-0 items-center justify-center rounded-xs bg-hover font-mono text-meta font-semibold text-ink">
											{variant.badge}
										</span>
										<h2 className="truncate text-ui font-semibold text-ink">{variant.title}</h2>
									</div>
									<p className="mt-1 text-meta text-muted">{variant.subtitle}</p>
								</header>
								<div className="p-3.5">
									<WorklogGroupView
										block={sampleBlock}
										cwd={SAMPLE_CWD}
										layout={variant.id}
										defaultExpanded
										onFork={noop}
										onNavigateTree={noop}
									/>
								</div>
							</section>
						))}
					</div>

					<section
						className={cn(
							"mx-auto mt-5 space-y-3 rounded-sm border border-line bg-page px-4 py-3",
							scope === "all" ? "max-w-[1440px]" : "max-w-[780px]",
						)}
						data-cli-logo-showcase=""
					>
						<div>
							<div className="mb-1.5 flex items-center justify-between gap-2">
								<h2 className="text-meta font-semibold text-ink">CLI Binaries · 保持终端短名 + 品牌 Logo（未知回退哈希色）</h2>
								<span className="text-meta text-subtle">{CLI_BINARY_SHOWCASE.length} samples</span>
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								{CLI_BINARY_SHOWCASE.map((bin) => {
									const logo = classifyCliToolLogo(bin);
									return logo ? (
										<span key={bin} data-bash-cli={bin} className="cli-chip cli-chip-branded">
											<CliToolLogo kind={logo} size={14} />
											<span>{bin}</span>
										</span>
									) : (
										<span key={bin} data-bash-cli={bin} data-cli-tone={cliToneForCommand(bin)} className="cli-chip">
											{bin}
										</span>
									);
								})}
							</div>
						</div>
						<div className="border-t border-line/70 pt-2.5">
							<div className="mb-1.5 flex items-center justify-between gap-2">
								<h2 className="text-meta font-semibold text-ink">MCP Servers · 规范产品名 + 品牌 Logo（未知回退哈希色）</h2>
								<span className="text-meta text-subtle">{MCP_SERVER_SHOWCASE.length} samples</span>
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								{MCP_SERVER_SHOWCASE.map((server) => {
									const logo = classifyCliToolLogo(server);
									const label = formatMcpServerName(server);
									return logo ? (
										<span key={server} data-mcp-server-chip={server} className="cli-chip cli-chip-branded cli-chip-mcp">
											<CliToolLogo kind={logo} size={14} />
											<span>{label}</span>
										</span>
									) : (
										<span
											key={server}
											data-mcp-server-chip={server}
											data-cli-tone={cliToneForCommand(server)}
											className="cli-chip cli-chip-mcp"
										>
											{label}
										</span>
									);
								})}
							</div>
						</div>
					</section>
				</div>
			</MarkdownFileOpenerContext.Provider>
		</div>
	);
}
