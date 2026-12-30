import { useMemo, useState } from "react";
import { Icon } from "../components/icons";
import { Markdown, MarkdownFileOpenerContext } from "../components/Markdown";
import { Button, cn, Pressable } from "../components/ui";
import type { AgentUIResponse, PendingAgentUIRequest, SessionEntryRecord } from "../nodes/contract";
import { buildResolvedApprovalRecord, type ResolvedApprovalRecord, settleApprovalRecord } from "../nodes/optimistic-ledger";
import { ApprovalCard } from "../nodes/workspace/AgentThreadView";
import {
	extractRunReceipt,
	groupTranscriptIntoRuns,
	type RunActionVisibility,
	RunCheckpointFooter,
	RunDirectiveHeader,
	type RunRailStyle,
	RunReceiptBar,
	type RunReceiptPosition,
	RunSection,
} from "../nodes/workspace/RunTimeline";
import { StatusGlyph } from "../nodes/workspace/status";
import { groupTranscriptEntries, WorklogGroupView } from "../nodes/workspace/WorklogGroup";

type CompareMode = "timeline" | "chat" | "compare";

const SAMPLE_CWD = "/Users/minhuw/Code/tokenzhang.com";
const BASE_TS = 1_797_780_000_000;
const ts = (offsetMs: number) => new Date(BASE_TS + offsetMs).toISOString();

function buildTimelineEntries(): SessionEntryRecord[] {
	return [
		// ── Run 1: Pure read-only Q&A (proves ZERO receipt chrome when no deliverables exist) ──
		{
			type: "message",
			id: "rt-u1",
			timestamp: ts(0),
			message: {
				role: "user",
				content: [{ type: "text", text: "先看一下 src/styles/global.css 的顶栏毛玻璃和移动端 tab 栏高度是怎么写的。" }],
			},
		},
		{
			type: "message",
			id: "rt-a1-tools",
			timestamp: ts(400),
			message: {
				role: "assistant",
				thinkingDurationMs: 680,
				content: [
					{ type: "thinking", thinking: "Inspecting top-bar and mobile tab-bar rules in global.css before changing anything." },
					{
						type: "toolCall",
						id: "rt-tc-read1",
						name: "read",
						arguments: { path: `${SAMPLE_CWD}/src/styles/global.css`, offset: 265, limit: 35 },
					},
					{
						type: "toolCall",
						id: "rt-tc-rg1",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && rg -n "tab-bar|top-bar" src/styles/global.css` },
					},
				],
			},
		},
		{
			type: "message",
			id: "rt-tr1",
			timestamp: ts(412),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-read1",
				toolName: "read",
				isError: false,
				durationMs: 12,
				content: [
					{
						type: "text",
						text: ".top-bar { position: sticky; top: 0; /* placeholder only */ }\n@media (max-width: 640px) { .tab-bar { height: 36px; } }",
					},
				],
			},
		},
		{
			type: "message",
			id: "rt-tr2",
			timestamp: ts(540),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-rg1",
				toolName: "bash",
				isError: false,
				durationMs: 128,
				content: [{ type: "text", text: "273:.top-bar {\n344:  .tab-bar { height: 36px; }" }],
			},
		},
		{
			type: "message",
			id: "rt-a1-final",
			timestamp: ts(1_320),
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "当前 [global.css](file:///Users/minhuw/Code/tokenzhang.com/src/styles/global.css#L273-L348) 里 `.top-bar` 只是透明占位，没有毛玻璃和底边线；移动端 `.tab-bar` 高度为 `36px`，触控热区偏小（建议提至 `40px`）。",
					},
				],
			},
		},

		// ── Run 2: Multi-tool + Workers + Commits + Checks + Table + Decision Card ──
		{
			type: "message",
			id: "rt-u2",
			timestamp: ts(65_000),
			message: {
				role: "user",
				content: [
					{
						type: "text",
						text: "把首页面板晃动、专利作者名高亮、Talks 地图和 /analytics 新功能一起修完，跑完验证后汇报结果并把需要我拍板的项列出来。",
					},
				],
			},
		},
		{
			type: "message",
			id: "rt-a2-step1",
			timestamp: ts(68_000),
			message: {
				role: "assistant",
				thinkingDurationMs: 2_100,
				content: [
					{
						type: "thinking",
						thinking: "Spawning focused workers for homepage CSS, Talks map, and /analytics extras, then landing and verifying each patch.",
					},
					{
						type: "toolCall",
						id: "rt-tc-w1",
						name: "worker",
						arguments: { action: "spawn", description: "Fix homepage panels & patent self-highlight" },
					},
					{
						type: "toolCall",
						id: "rt-tc-w2",
						name: "worker",
						arguments: { action: "spawn", description: "Fix Talks map & mobile tap targets" },
					},
					{
						type: "toolCall",
						id: "rt-tc-w3",
						name: "worker",
						arguments: { action: "spawn", description: "Implement /analytics chart extras" },
					},
					{
						type: "toolCall",
						id: "rt-tc-edit1",
						name: "edit",
						arguments: {
							path: `${SAMPLE_CWD}/src/styles/global.css`,
							oldText: ".top-bar {\n  position: sticky;\n  top: 0;\n}\n@media (max-width: 640px) {\n  .tab-bar { height: 36px; }\n}",
							newText:
								".top-bar {\n  position: sticky;\n  top: 0;\n  background: rgb(255 255 255 / 0.84);\n  backdrop-filter: blur(12px);\n  border-bottom: 1px solid var(--line);\n}\n@media (max-width: 640px) {\n  .tab-bar { height: 40px; }\n}",
						},
					},
					{
						type: "toolCall",
						id: "rt-tc-edit2",
						name: "edit",
						arguments: {
							path: `${SAMPLE_CWD}/src/components/HomePage.astro`,
							oldText: "const highlight = displayAuthor === SELF_NAME;",
							newText:
								"const normalized = displayAuthor.replace(/\\u00a0/g, ' ').trim();\nconst highlight = normalized === SELF_NAME && showAccent;",
						},
					},
					{
						type: "toolCall",
						id: "rt-tc-edit3",
						name: "edit",
						arguments: {
							path: `${SAMPLE_CWD}/src/pages/analytics.astro`,
							oldText: "const showGrid = false;",
							newText: "const showGrid = true;\nconst enableKeyboardReadout = true;\nconst visitorLabel = 'Unique visitors';",
						},
					},
					{
						type: "toolCall",
						id: "rt-tc-edit4",
						name: "edit",
						arguments: {
							path: `${SAMPLE_CWD}/AGENTS.md`,
							oldText: "- Production builds set `SKIP_LOCAL_PAPERS=1`.",
							newText: "- Production builds set `SKIP_LOCAL_PAPERS=1` so CI stays deterministic.",
						},
					},
				],
			},
		},
		{
			type: "message",
			id: "rt-tr-w1",
			timestamp: ts(68_120),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-w1",
				toolName: "worker",
				isError: false,
				durationMs: 120,
				content: [{ type: "text", text: "Worker w-1 finished" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-w2",
			timestamp: ts(68_240),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-w2",
				toolName: "worker",
				isError: false,
				durationMs: 120,
				content: [{ type: "text", text: "Worker w-2 finished" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-w3",
			timestamp: ts(68_360),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-w3",
				toolName: "worker",
				isError: false,
				durationMs: 120,
				content: [{ type: "text", text: "Worker w-3 finished" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-e1",
			timestamp: ts(68_380),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-edit1",
				toolName: "edit",
				isError: false,
				durationMs: 6,
				content: [{ type: "text", text: "Updated global.css" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-e2",
			timestamp: ts(68_390),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-edit2",
				toolName: "edit",
				isError: false,
				durationMs: 5,
				content: [{ type: "text", text: "Updated HomePage.astro" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-e3",
			timestamp: ts(68_400),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-edit3",
				toolName: "edit",
				isError: false,
				durationMs: 7,
				content: [{ type: "text", text: "Updated analytics.astro" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-e4",
			timestamp: ts(68_410),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-edit4",
				toolName: "edit",
				isError: false,
				durationMs: 4,
				content: [{ type: "text", text: "Updated AGENTS.md" }],
			},
		},
		{
			type: "message",
			id: "rt-a2-step2",
			timestamp: ts(74_000),
			message: {
				role: "assistant",
				thinkingDurationMs: 1_450,
				content: [
					{
						type: "thinking",
						thinking:
							"Running verification suite, building Astro bundle, committing verified slices, and confirming the local dev server is live.",
					},
					{ type: "toolCall", id: "rt-tc-test", name: "bash", arguments: { command: `cd ${SAMPLE_CWD} && pnpm test` } },
					{ type: "toolCall", id: "rt-tc-build", name: "bash", arguments: { command: `cd ${SAMPLE_CWD} && pnpm run build` } },
					{
						type: "toolCall",
						id: "rt-tc-c1",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && git commit -m "fix: steady homepage panels and patent highlight"` },
					},
					{
						type: "toolCall",
						id: "rt-tc-c2",
						name: "bash",
						arguments: { command: `cd ${SAMPLE_CWD} && git commit -m "feat: Talks map and /analytics readout"` },
					},
					{ type: "toolCall", id: "rt-tc-dev", name: "bash", arguments: { command: `curl -sI http://127.0.0.1:4321/ | head -n 1` } },
				],
			},
		},
		{
			type: "message",
			id: "rt-tr-test",
			timestamp: ts(77_200),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-test",
				toolName: "bash",
				isError: false,
				durationMs: 3_200,
				content: [{ type: "text", text: "✓ 24 passed (24)" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-build",
			timestamp: ts(81_600),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-build",
				toolName: "bash",
				isError: false,
				durationMs: 4_400,
				content: [{ type: "text", text: "Complete! Built in 4.38s." }],
			},
		},
		{
			type: "message",
			id: "rt-tr-c1",
			timestamp: ts(81_820),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-c1",
				toolName: "bash",
				isError: false,
				durationMs: 220,
				content: [{ type: "text", text: "[main 1ed1f51] fix: steady homepage panels and patent highlight" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-c2",
			timestamp: ts(82_040),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-c2",
				toolName: "bash",
				isError: false,
				durationMs: 220,
				content: [{ type: "text", text: "[main c9c365b] feat: Talks map and /analytics readout" }],
			},
		},
		{
			type: "message",
			id: "rt-tr-dev",
			timestamp: ts(82_120),
			message: {
				role: "toolResult",
				toolCallId: "rt-tc-dev",
				toolName: "bash",
				isError: false,
				durationMs: 80,
				content: [{ type: "text", text: "HTTP/1.1 200 OK — http://127.0.0.1:4321/" }],
			},
		},
		{
			type: "message",
			id: "rt-a2-final",
			timestamp: ts(84_500),
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: [
							"本轮已完成 3 个并行 worker 的全部修复并提交（`1ed1f51`、`c9c365b`），本地开发服务器 `http://127.0.0.1:4321/` 已更新：",
							"",
							"| 模块 | 核心变更 | 验证结果 |",
							"| --- | --- | --- |",
							"| 首页与专利高亮 | 修复非断行空格匹配与顶栏毛玻璃 | 1440 / 390 实测通过 |",
							"| Talks 地图与列表 | 补齐移动端触控热区与键盘焦点 | 768 / 1024 双布局通过 |",
							"| `/analytics` | 新增网格线、触控读数与访客文案对齐 | `pnpm test` + `build` 全绿 |",
							"",
							"**推送前请注意**：推送到 GitHub 会触发生产自动部署，所以我先保留在本地，等你确认下方决策后再执行。",
						].join("\n"),
					},
				],
			},
		},
	];
}

const DECISIONS_REQUEST: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
	id: "ui-timeline-ask",
	method: "ask_user",
	title: "Remaining Decisions Before Push",
	createdAt: BASE_TS + 85_000,
	payload: {
		title: "Remaining Decisions Before Push",
		submitLabel: "Confirm decisions",
		questions: [
			{
				id: "logos",
				header: "Wide Logos",
				prompt: "5 个宽文字 logo 如何处理？",
				kind: "single",
				options: [
					{ id: "mark", label: "改用图形标志或校徽", recommended: true, description: "横向比例更均衡，移动端不再拥挤。" },
					{ id: "keep", label: "保留现有文字样式", description: "维持原貌，仅微调内边距。" },
				],
			},
			{
				id: "push",
				header: "Deploy",
				prompt: "确认修改后是否直接推送并触发生产部署？",
				kind: "single",
				options: [
					{ id: "local", label: "先留本地，我在 Safari 看完再推", recommended: true },
					{ id: "push", label: "直接推送到 GitHub 并部署" },
				],
			},
		],
	},
};

export function RunTimelinePreview() {
	const [compareMode, setCompareMode] = useState<CompareMode>("timeline");
	const [receiptPosition, setReceiptPosition] = useState<RunReceiptPosition>("below");
	const [actionVisibility, setActionVisibility] = useState<RunActionVisibility>("hover");
	const [railStyle, setRailStyle] = useState<RunRailStyle>("clean");
	const [showLiveRun, setShowLiveRun] = useState(false);
	const [resolvedDecision, setResolvedDecision] = useState<ResolvedApprovalRecord | undefined>(undefined);
	const [lastAction, setLastAction] = useState<string | null>(null);

	const entries = useMemo(() => buildTimelineEntries(), []);
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const runs = useMemo(() => groupTranscriptIntoRuns(grouped), [grouped]);
	const receipts = useMemo(() => runs.map((run) => extractRunReceipt(run.worklogs, SAMPLE_CWD)), [runs]);

	const handleRespond = async (requestId: string, response: AgentUIResponse) => {
		setLastAction(`Answered ${requestId}`);
		setResolvedDecision(
			settleApprovalRecord(
				buildResolvedApprovalRecord({
					requestId,
					request: DECISIONS_REQUEST,
					response,
					anchorEntryId: null,
				}),
			),
		);
	};

	const renderTimelineColumn = () => (
		<div className="space-y-6" data-preview-timeline-column="">
			{runs.map((run, idx) => {
				const receipt = receipts[idx]!;
				const isSecondRun = idx === 1;
				const timeLabel = idx === 0 ? "6m ago" : "2m ago";
				return (
					<RunSection
						key={run.id}
						runIndex={run.index}
						receiptPosition={receiptPosition}
						railStyle={railStyle}
						directive={
							run.directive && (
								<RunDirectiveHeader
									runIndex={run.index}
									text={run.directive.text}
									timeLabel={timeLabel}
									imageCount={run.directive.imageCount}
									railStyle={railStyle}
									onFork={() => setLastAction(`Fork from Run #${run.index} directive`)}
								/>
							)
						}
						trace={
							run.worklogs.length > 0 && (
								<div className="space-y-1">
									{run.worklogs.map((wl) => (
										<WorklogGroupView key={wl.id} block={wl} cwd={SAMPLE_CWD} layout="grouped" />
									))}
								</div>
							)
						}
						receipt={
							receipt.hasDeliverables ? (
								<RunReceiptBar receipt={receipt} onOpenFile={(path) => setLastAction(`Open diff → ${path.split("/").pop()}`)} />
							) : null
						}
						briefing={
							run.assistants.length > 0 && (
								<div className="space-y-2 font-reading text-ui text-ink">
									{run.assistants.map((item) => (
										<Markdown key={item.id} text={item.text} />
									))}
								</div>
							)
						}
						decisions={
							isSecondRun && (
								<div className="pt-0.5">
									<ApprovalCard
										agentId="ag-preview"
										request={resolvedDecision ? undefined : DECISIONS_REQUEST}
										resolved={resolvedDecision}
										onRespond={handleRespond}
									/>
								</div>
							)
						}
						footer={
							run.checkpointEntryId && (
								<RunCheckpointFooter
									entryId={run.checkpointEntryId}
									runIndex={run.index}
									durationMs={run.totalDurationMs}
									toolCount={run.toolCount}
									errorCount={run.errorCount}
									branchCount={isSecondRun ? 2 : 1}
									copyText={run.copyText}
									actionVisibility={actionVisibility}
									railStyle={railStyle}
									onFork={(id) => setLastAction(`Fork checkpoint → ${id}`)}
									onNavigateTree={(id) => setLastAction(`Branch tree → ${id}`)}
								/>
							)
						}
					/>
				);
			})}

			{showLiveRun && (
				<RunSection
					runIndex={runs.length + 1}
					railStyle={railStyle}
					isLive
					directive={
						<RunDirectiveHeader
							runIndex={runs.length + 1}
							text="把 5 个宽文字 logo 换成 SVG 图形校徽，然后用 Playwright 复核 390px 与 1440px 视口。"
							timeLabel="just now"
							isLive
							railStyle={railStyle}
						/>
					}
					trace={
						<div className="inline-flex items-center gap-2 py-0.5 text-meta text-subtle" data-run-live-trace="">
							<StatusGlyph mark="working" size={14} />
							<span>Running 2 checks · verifying 390px mobile tap targets…</span>
						</div>
					}
				/>
			)}
		</div>
	);

	const renderCurrentChatColumn = () => (
		<div className="space-y-3" data-preview-chat-column="">
			{grouped.map((item) => {
				if (item.kind === "worklog") {
					return (
						<WorklogGroupView
							key={item.id}
							block={item}
							cwd={SAMPLE_CWD}
							layout="grouped"
							onFork={(id) => setLastAction(`Chat fork → ${id}`)}
							onNavigateTree={(id) => setLastAction(`Chat branch → ${id}`)}
						/>
					);
				}
				if (item.kind === "assistant") {
					return (
						<div key={item.id} className="space-y-1.5 font-reading text-ui text-ink">
							<Markdown text={item.text} />
							<div className="flex items-center gap-3 pt-0.5 text-meta text-subtle">
								<Button type="button" variant="ghost" size="xs" onClick={() => setLastAction(`Legacy copy → ${item.id}`)}>
									Copy
								</Button>
								<Button type="button" variant="ghost" size="xs" onClick={() => setLastAction(`Legacy fork → ${item.id}`)}>
									Fork here
								</Button>
								<Button type="button" variant="ghost" size="xs" onClick={() => setLastAction(`Legacy branch → ${item.id}`)}>
									Navigate branch
								</Button>
							</div>
						</div>
					);
				}
				if (item.kind === "entry" && !("oversized" in item.entry)) {
					const text =
						item.entry.id === "rt-u1"
							? "先看一下 src/styles/global.css 的顶栏毛玻璃和移动端 tab 栏高度是怎么写的。"
							: "把首页面板晃动、专利作者名高亮、Talks 地图和 /analytics 新功能一起修完，跑完验证后汇报结果并把需要我拍板的项列出来。";
					return (
						<div key={item.id} className="flex justify-end">
							<div className="w-fit max-w-[82%] rounded-md border border-line/70 bg-soft px-3 py-1.5 font-reading text-ui text-ink">
								<p className="whitespace-pre-wrap break-words">{text}</p>
							</div>
						</div>
					);
				}
				return null;
			})}
		</div>
	);

	return (
		<MarkdownFileOpenerContext.Provider value={(target) => setLastAction(`Open → ${target.path.split("/").pop()}`)}>
			<div className="flex min-h-0 flex-1 flex-col bg-page text-ink" data-run-timeline-preview="">
				<div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
					<div className="flex min-w-0 items-center gap-3">
						<h1 className="truncate text-ui font-semibold text-ink">Path 1 · Run Timeline Prototype</h1>
						{lastAction && (
							<span
								className="inline-flex shrink-0 items-center rounded-xs bg-soft px-2 py-0.5 font-mono text-meta text-blue"
								data-timeline-last-action=""
							>
								{lastAction}
							</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<div className="inline-flex items-center gap-0.5 rounded-sm bg-sidebar p-0.5" role="group" aria-label="View mode">
							{(
								[
									{ id: "timeline", label: "Run Timeline" },
									{ id: "chat", label: "Current Chat" },
									{ id: "compare", label: "Side-by-Side" },
								] as const
							).map((m) => (
								<Pressable
									key={m.id}
									type="button"
									onClick={() => setCompareMode(m.id)}
									aria-pressed={compareMode === m.id}
									data-timeline-mode={m.id}
									className={cn(
										"h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
										compareMode === m.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{m.label}
								</Pressable>
							))}
						</div>
						{resolvedDecision && (
							<Button type="button" variant="secondary" size="xs" onClick={() => setResolvedDecision(undefined)}>
								<Icon name="refresh" size={14} />
								<span>Reset card</span>
							</Button>
						)}
					</div>
				</div>

				<div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-sidebar/40 px-5 py-1.5 text-meta">
					<div className="flex items-center gap-1.5">
						<span className="font-medium text-subtle">Receipt</span>
						<div className="inline-flex items-center gap-0.5 rounded-sm bg-sidebar p-0.5" role="group" aria-label="Receipt position">
							{(
								[
									{ id: "above", label: "Above Briefing" },
									{ id: "below", label: "Below Briefing" },
								] as const
							).map((opt) => (
								<Pressable
									key={opt.id}
									type="button"
									onClick={() => setReceiptPosition(opt.id)}
									aria-pressed={receiptPosition === opt.id}
									data-timeline-receipt-pos={opt.id}
									className={cn(
										"h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
										receiptPosition === opt.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{opt.label}
								</Pressable>
							))}
						</div>
					</div>

					<div className="flex items-center gap-1.5">
						<span className="font-medium text-subtle">Checkpoint icons</span>
						<div
							className="inline-flex items-center gap-0.5 rounded-sm bg-sidebar p-0.5"
							role="group"
							aria-label="Checkpoint action visibility"
						>
							{(
								[
									{ id: "subtle", label: "Subtle Always" },
									{ id: "hover", label: "Hover Only" },
								] as const
							).map((opt) => (
								<Pressable
									key={opt.id}
									type="button"
									onClick={() => setActionVisibility(opt.id)}
									aria-pressed={actionVisibility === opt.id}
									data-timeline-actions-vis={opt.id}
									className={cn(
										"h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
										actionVisibility === opt.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{opt.label}
								</Pressable>
							))}
						</div>
					</div>

					<div className="flex items-center gap-1.5">
						<span className="font-medium text-subtle">Structure</span>
						<div className="inline-flex items-center gap-0.5 rounded-sm bg-sidebar p-0.5" role="group" aria-label="Run rail style">
							{(
								[
									{ id: "spine", label: "Left Spine" },
									{ id: "clean", label: "Clean Section" },
								] as const
							).map((opt) => (
								<Pressable
									key={opt.id}
									type="button"
									onClick={() => setRailStyle(opt.id)}
									aria-pressed={railStyle === opt.id}
									data-timeline-rail={opt.id}
									className={cn(
										"h-6 items-center rounded-xs px-2 text-meta font-medium transition-colors",
										railStyle === opt.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{opt.label}
								</Pressable>
							))}
						</div>
					</div>

					<Pressable
						type="button"
						onClick={() => setShowLiveRun((v) => !v)}
						aria-pressed={showLiveRun}
						data-timeline-live-toggle=""
						className={cn(
							"ml-auto h-6 items-center gap-1.5 rounded-sm px-2 text-meta font-medium transition-colors",
							showLiveRun ? "bg-blue/10 text-blue" : "bg-sidebar text-subtle hover:text-ink",
						)}
					>
						<span className={cn("size-1.5 rounded-full", showLiveRun ? "bg-blue" : "bg-subtle/60")} aria-hidden="true" />
						<span>Show Live Run #3</span>
					</Pressable>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
					{compareMode === "compare" ? (
						<div className="mx-auto grid max-w-[1440px] grid-cols-1 gap-6 lg:grid-cols-2">
							<section className="flex min-w-0 flex-col overflow-hidden rounded-sm border border-line bg-page">
								<header className="flex min-h-7 items-center gap-2 border-b border-line bg-sidebar/70 px-3.5 py-1.5">
									<span className="rounded-xs bg-code px-1.5 py-0.5 font-mono text-meta text-subtle">Before</span>
									<span className="text-meta font-medium text-muted">Current Chat Bubbles + Floating Text Links</span>
								</header>
								<div className="p-5">{renderCurrentChatColumn()}</div>
							</section>
							<section className="flex min-w-0 flex-col overflow-hidden rounded-sm border border-line bg-page">
								<header className="flex min-h-7 items-center gap-2 border-b border-line bg-sidebar/70 px-3.5 py-1.5">
									<span className="rounded-xs bg-green-soft px-1.5 py-0.5 font-mono text-meta font-medium text-green">After</span>
									<span className="text-meta font-medium text-ink">Path 1 · Run Timeline (Directive + Receipt + Checkpoint)</span>
								</header>
								<div className="p-5">{renderTimelineColumn()}</div>
							</section>
						</div>
					) : (
						<div className="mx-auto max-w-[760px]">{compareMode === "timeline" ? renderTimelineColumn() : renderCurrentChatColumn()}</div>
					)}
				</div>
			</div>
		</MarkdownFileOpenerContext.Provider>
	);
}
