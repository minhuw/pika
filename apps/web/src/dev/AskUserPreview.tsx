import { useState } from "react";
import { Icon } from "../components/icons";
import { Keycap, KeycapGroup } from "../components/Keycap";
import type { AgentUIResponse, PendingAgentUIRequest } from "../nodes/contract";
import { buildResolvedApprovalRecord, type ResolvedApprovalRecord, settleApprovalRecord } from "../nodes/optimistic-ledger";
import { ApprovalCard } from "../nodes/workspace/AgentThreadView";
import { groupTranscriptEntries, type WorklogBlock, WorklogGroupView } from "../nodes/workspace/WorklogGroup";

const MULTI_QUESTION_REQUEST: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
	id: "ui-ask-multi",
	method: "ask_user",
	title: "Interactive UI Design Decisions",
	createdAt: 1_796_650_000_000,
	payload: {
		title: "Interactive UI Design Decisions",
		description: "Confirm these three choices before generating the migration and UI components.",
		submitLabel: "Apply choices",
		questions: [
			{
				id: "surface",
				header: "Output Surface",
				prompt: "How should structured MCP array results render inside the recessed output well?",
				description: "Client-side interaction avoids an extra LLM round-trip when inspecting PR lists or SQL rows.",
				kind: "single",
				options: [
					{
						id: "table_toggle",
						label: "Auto-detect Table | JSON | Raw",
						description: "Render homogeneous object arrays as a sortable, filterable Graphite table by default with instant JSON/Raw toggle.",
						badge: "Zero LLM trips",
						recommended: true,
					},
					{
						id: "pretty_only",
						label: "Keep Pretty JSON with Head+Tail folding",
						description: "Simpler visual footprint; rely on folding and copy-to-clipboard without table columns.",
						badge: "Minimal",
					},
					{
						id: "cards",
						label: "Compact stacked summary cards",
						description: "Better for narrow split panes, though harder to compare numeric columns side by side.",
					},
				],
			},
			{
				id: "controls",
				header: "Controls",
				prompt: "Which local client-side controls should be enabled on long tool outputs?",
				kind: "multi",
				options: [
					{
						id: "filter",
						label: "Inline keyword / regex filter",
						description: "Filter 200+ line test or build logs to matching lines without leaving the card.",
						recommended: true,
					},
					{
						id: "sort",
						label: "Column click-to-sort on tables",
						description: "Sort numeric, duration, or text columns ascending/descending in memory.",
						recommended: true,
					},
					{
						id: "csv",
						label: "Copy as CSV / Markdown table",
						description: "One-click copy for pasting results into docs or spreadsheets.",
					},
				],
			},
			{
				id: "scope",
				header: "Scope Note",
				prompt: "Any specific MCP server or command output we should prioritize in fixtures?",
				kind: "text",
				required: false,
				placeholder: "e.g. GitHub PRs, Linear issues, PostgreSQL rows, cargo test…",
			},
		],
	},
};

const SINGLE_QUESTION_REQUEST: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
	id: "ui-ask-single",
	method: "ask_user",
	title: "Streaming cursor placement",
	createdAt: 1_796_650_010_000,
	payload: {
		title: "Streaming cursor placement",
		questions: [
			{
				id: "cursor",
				prompt: "Which streaming indicator feels cleanest while prose is actively generating?",
				kind: "single",
				options: [
					{
						id: "inline_css",
						label: "Inline CSS breathing caret",
						description: "Sits directly after the final word with 0px height jump when streaming settles.",
						recommended: true,
					},
					{
						id: "footer_only",
						label: "Footer status glyph only (no caret)",
						description: "Relies solely on the subtle bottom `Streaming…` status line.",
					},
				],
			},
		],
	},
};

function buildSampleAskWorklog(): WorklogBlock {
	const entries = [
		{
			type: "message",
			id: "ask-a1",
			timestamp: "2026-12-20T05:55:00.000Z",
			message: {
				role: "assistant",
				thinkingDurationMs: 410,
				content: [
					{ type: "thinking", thinking: "**Clarify storage & rollout**\nNeed confirmation on storage backend and output controls before editing." },
					{
						type: "toolCall",
						id: "tc-ask-1",
						name: "ask_user",
						arguments: {
							title: "Interactive UI Design Decisions",
							questions: [
								{ id: "surface", header: "Output Surface", prompt: "How should structured MCP array results render?" },
								{ id: "controls", header: "Controls", prompt: "Which local client-side controls should be enabled?" },
							],
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "ask-tr1",
			timestamp: "2026-12-20T05:55:08.420Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-ask-1",
				toolName: "ask_user",
				isError: false,
				durationMs: 8420,
				details: {
					status: "answered",
					questionCount: 2,
					summary: "Output Surface: Auto-detect Table | JSON | Raw · Controls: Inline filter, Column sort",
					answers: [
						{
							questionId: "surface",
							header: "Output Surface",
							prompt: "How should structured MCP array results render?",
							selected: [{ id: "table_toggle", label: "Auto-detect Table | JSON | Raw" }],
						},
						{
							questionId: "controls",
							header: "Controls",
							prompt: "Which local client-side controls should be enabled?",
							selected: [
								{ id: "filter", label: "Inline keyword / regex filter" },
								{ id: "sort", label: "Column click-to-sort on tables" },
							],
						},
					],
					note: "Keep light & dark contrast calm",
				},
				content: [
					{
						type: "text",
						text: "User answered the interactive questions:\n- Output Surface: Auto-detect Table | JSON | Raw [table_toggle]\n- Controls: Inline keyword / regex filter [filter]; Column click-to-sort on tables [sort]",
					},
				],
			},
		},
	];
	const block = groupTranscriptEntries(entries).find((item): item is WorklogBlock => item.kind === "worklog");
	if (!block) throw new Error("Expected ask_user sample WorklogBlock");
	return block;
}

const SAMPLE_ASK_WORKLOG = buildSampleAskWorklog();

const FINDINGS_REQUEST: Extract<PendingAgentUIRequest, { method: "findings_picker" }> = {
	id: "ui-find-1",
	method: "findings_picker",
	title: "Audit findings to apply",
	createdAt: 1_796_650_020_000,
	payload: {
		title: "Audit findings to apply",
		findings: [
			{
				id: "f1",
				title: "Memoize frozen Markdown blocks during streaming",
				summary: "Avoids re-parsing settled paragraphs and tables while the tail grows.",
				kind: "perf",
				effort: "low",
				risk: "low",
				recommended: true,
			},
			{
				id: "f2",
				title: "Gate destructive worktree prune behind confirmation",
				summary: "Protects dirty user branches from accidental cleanup on reconnect.",
				kind: "safety",
				effort: "medium",
				risk: "high",
				recommended: true,
			},
		],
	},
};

const DIFF_REVIEW_REQUEST: Extract<PendingAgentUIRequest, { method: "diff_review" }> = {
	id: "ui-diff-1",
	method: "diff_review",
	title: "Review AGENTS.md",
	createdAt: 1_796_650_025_000,
	payload: {
		path: "AGENTS.md",
		tool: "edit",
		before: `${[
			"## Favicon",
			"",
			"- `public/favicon.png` is the canonical generated raster icon.",
			"- On an explicit favicon redesign request, delete or regenerate all sizes.",
			"",
			"## Papers / R2",
			"",
			"- Canonical PDFs live in `papers/*.pdf` (stable slugs).",
			"- Local/dev: `pnpm sync-papers` (also `predev` / `prebuild`).",
			"- Production: GitHub Actions (`.github/workflows/deploy.yml`).",
			"- Production builds set `SKIP_LOCAL_PAPERS=1`; this keeps the image slim.",
			"- Downloads are linked as `/papers/<file>.pdf` on the site.",
		].join("\n")}\n`,
		after: `${[
			"## Favicon",
			"",
			"- `public/favicon.png` is the canonical generated raster icon.",
			"- `public/favicon.svg` is kept in sync for crisp vector tabs.",
			"- On an explicit favicon redesign request, delete or regenerate all sizes.",
			"",
			"## Papers / R2",
			"",
			"- Canonical PDFs live in `papers/*.pdf` (stable slugs).",
			"- Local/dev: `pnpm sync-papers` (also `predev` / `prebuild`).",
			"- Production: GitHub Actions (`.github/workflows/deploy.yml`) syncs diffs to R2.",
			"- Production builds set `SKIP_LOCAL_PAPERS=1` so CI stays deterministic.",
			"- Downloads are linked as `/papers/<file>.pdf` on the site.",
		].join("\n")}\n`,
	},
};

const CONFIRM_REQUEST: Extract<PendingAgentUIRequest, { method: "confirm" }> = {
	id: "ui-conf-1",
	method: "confirm",
	title: "Deploy updated Cloudflare Worker?",
	message: "This will publish workers/pika-edge to production with zero-downtime DO rollover.",
	createdAt: 1_796_650_030_000,
};

export function AskUserPreview() {
	const [resolvedMulti, setResolvedMulti] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [resolvedSingle, setResolvedSingle] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [resolvedDiff, setResolvedDiff] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [resolvedFindings, setResolvedFindings] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [resolvedConfirm, setResolvedConfirm] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [lastPayload, setLastPayload] = useState<{ requestId: string; response: AgentUIResponse } | null>(null);
	const [resetSeq, setResetSeq] = useState(0);

	const handleRespond =
		(
			req: PendingAgentUIRequest,
			setResolved: (next: ResolvedApprovalRecord | undefined) => void,
		) =>
		async (requestId: string, response: AgentUIResponse) => {
			setLastPayload({ requestId, response });
			const record = settleApprovalRecord(
				buildResolvedApprovalRecord({
					requestId,
					request: req,
					response,
					anchorEntryId: null,
				}),
			);
			setResolved(record);
		};

	const resetAll = () => {
		setResolvedMulti(undefined);
		setResolvedSingle(undefined);
		setResolvedDiff(undefined);
		setResolvedFindings(undefined);
		setResolvedConfirm(undefined);
		setLastPayload(null);
		setResetSeq((n) => n + 1);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-page text-ink" data-ask-user-preview="">
			<div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
				<div className="flex min-w-0 items-center gap-3">
					<h1 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">
						Interactive Agent Questions <span className="font-mono text-[12px] font-normal text-muted">ask_user</span>
					</h1>
					<span className="hidden items-center gap-2 text-[11px] text-subtle md:inline-flex">
						<span className="inline-flex items-center gap-1">
							<Keycap token="1–9" tone="ghost" />
							<span>select</span>
						</span>
						<span className="text-line-strong">·</span>
						<span className="inline-flex items-center gap-1">
							<KeycapGroup keys={["left", "right"]} tone="ghost" />
							<span>tabs</span>
						</span>
						<span className="text-line-strong">·</span>
						<span className="inline-flex items-center gap-1">
							<KeycapGroup keys={["cmd", "enter"]} tone="ghost" />
							<span>submit</span>
						</span>
						<span className="text-line-strong">·</span>
						<span className="inline-flex items-center gap-1">
							<span>hold</span>
							<Keycap token="opt" tone="ghost" />
							<span>/</span>
							<Keycap token="cmd" tone="ghost" />
						</span>
					</span>
				</div>
				<button
					type="button"
					onClick={resetAll}
					data-ask-preview-reset=""
					className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] bg-soft px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover"
				>
					<Icon name="refresh" size={12} />
					<span>Reset cards</span>
				</button>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
				<div className="mx-auto max-w-[740px] space-y-6">
					<section className="space-y-2">
						<div className="flex items-baseline justify-between gap-2">
							<h2 className="text-[13px] font-semibold text-ink">1 · Multi-Question Decision Card</h2>
							<span className="text-[11px] text-subtle">Single-select · Multi-select · Optional free text · Built-in Other</span>
						</div>
						<ApprovalCard
							key={`multi-${resetSeq}`}
							agentId="ag-preview"
							request={resolvedMulti ? undefined : MULTI_QUESTION_REQUEST}
							resolved={resolvedMulti}
							onRespond={handleRespond(MULTI_QUESTION_REQUEST, setResolvedMulti)}
						/>
					</section>

					<section className="space-y-2">
						<div className="flex items-baseline justify-between gap-2">
							<h2 className="text-[13px] font-semibold text-ink">2 · Single-Question Quick Choice</h2>
							<span className="text-[11px] text-subtle">Zero tab bar chrome · Recommended badge</span>
						</div>
						<ApprovalCard
							key={`single-${resetSeq}`}
							agentId="ag-preview"
							request={resolvedSingle ? undefined : SINGLE_QUESTION_REQUEST}
							resolved={resolvedSingle}
							onRespond={handleRespond(SINGLE_QUESTION_REQUEST, setResolvedSingle)}
						/>
					</section>

					{lastPayload && (
						<section className="overflow-hidden rounded-[6px] border border-line bg-code/65" data-ask-preview-payload="">
							<div className="flex items-center justify-between border-b border-line px-3 py-1.5 font-mono text-[11px] text-subtle">
								<span>Last AgentUIResponse → {lastPayload.requestId}</span>
								<span className="text-green">E2E payload</span>
							</div>
							<pre className="m-0 overflow-x-auto px-3 py-2 font-mono text-[12px] leading-[1.5] text-ink">
								{JSON.stringify(lastPayload.response, null, 2)}
							</pre>
						</section>
					)}

					<section className="space-y-2">
						<div className="flex items-baseline justify-between gap-2">
							<h2 className="text-[13px] font-semibold text-ink">
								3 · Worklog <code className="font-mono text-[12px] font-normal text-muted">ask_user</code> Tool Record
							</h2>
							<span className="text-[11px] text-subtle">Expand the Asked row to inspect recorded Q&A</span>
						</div>
						<div className="rounded-[6px] border border-line bg-page px-4 py-3">
							<WorklogGroupView block={SAMPLE_ASK_WORKLOG} layout="grouped" defaultExpanded />
						</div>
					</section>

					<section className="space-y-3">
						<div className="flex items-baseline justify-between gap-2">
							<h2 className="text-[13px] font-semibold text-ink">4 · Unified Graphite Diff Review, Findings & Approval Cards</h2>
							<span className="text-[11px] text-subtle">Same 3-surface Graphite card chrome + seamless @pierre/diffs</span>
						</div>
						<ApprovalCard
							key={`diff-${resetSeq}`}
							agentId="ag-preview"
							request={resolvedDiff ? undefined : DIFF_REVIEW_REQUEST}
							resolved={resolvedDiff}
							onRespond={handleRespond(DIFF_REVIEW_REQUEST, setResolvedDiff)}
						/>
						<ApprovalCard
							key={`findings-${resetSeq}`}
							agentId="ag-preview"
							request={resolvedFindings ? undefined : FINDINGS_REQUEST}
							resolved={resolvedFindings}
							onRespond={handleRespond(FINDINGS_REQUEST, setResolvedFindings)}
						/>
						<ApprovalCard
							key={`confirm-${resetSeq}`}
							agentId="ag-preview"
							request={resolvedConfirm ? undefined : CONFIRM_REQUEST}
							resolved={resolvedConfirm}
							onRespond={handleRespond(CONFIRM_REQUEST, setResolvedConfirm)}
						/>
					</section>
				</div>
			</div>
		</div>
	);
}
