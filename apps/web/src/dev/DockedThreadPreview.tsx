/** Dev only: a conversation docked beside a document, with tool calls, a list, a link to the document, and a running call. */
import { useMemo, useState } from "react";
import type { AgentThreadState } from "../nodes/client";
import type { AgentInfo, SessionEntryRecord } from "../nodes/contract";
import { AgentThreadView } from "../nodes/workspace/AgentThreadView";
import { CompanionAgentPane } from "../nodes/workspace/CompanionAgentPane";
import { type DocumentLinks, DocumentLinksContext } from "../nodes/workspace/documentLinks";
import type { HarnessModelProvider } from "../nodes/workspace/modelPreferences";
import type { SurfaceContextChip } from "../nodes/workspace/surfaceContext";

const CWD = "/Users/demo/Code/pika";
const PROVIDERS: readonly HarnessModelProvider[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [{ id: "claude-opus-5-6", name: "Claude Opus 5.6", reasoning: true, contextWindow: 1_000_000 }],
	},
];

const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });

/** What the text mode calls the edit that the scripts make in the sample document. */
export const SAMPLE_EDIT = "Edited a paragraph in “3. 合并与冲突”";

/** `messy` adds what goes wrong or gets long: thoughts, many steps, a failed call, long names. */
export function dockedThread({ documentId, now, messy = false }: { documentId: string; now: number; messy?: boolean }): {
	agent: AgentInfo;
	thread: AgentThreadState;
} {
	const messages: [secondsAgo: number, Record<string, unknown>][] = [
		[520, { role: "user", content: [text("第 3 节说“日志过长时会清理”，太含糊了。查一下代码里实际的条件，改准确。")] }],
		[
			480,
			{
				role: "assistant",
				content: [
					...(messy ? [{ type: "thinking", thinking: "先找出合并的条件，再改文档。", durationMs: 4200 }] : []),
					call("grep", "ffgrep", { pattern: "compact", path: "packages/docs-worker/src" }),
				],
			},
		],
		[
			478,
			{
				role: "toolResult",
				toolCallId: "grep",
				toolName: "ffgrep",
				durationMs: 2100,
				content: [text(Array.from({ length: 6 }, (_, i) => `packages/docs-worker/src/log.ts:${i + 10}: compact(${i})`).join("\n"))],
			},
		],
		...(messy
			? ([
					[
						470,
						{
							role: "assistant",
							content: [
								call("r1", "read", { path: `${CWD}/packages/documents/src/authority.ts`, offset: 380, limit: 60 }),
								call("r2", "bash", { command: `cd ${CWD} && pnpm --filter @pika/documents test -- --run compaction-with-a-long-name` }),
								call("r3", "edit", { path: "packages/documents/src/a/very/deep/folder/storage.ts", oldText: "a", newText: "b\nc" }),
								call("r4", "document_read", { documentId }),
								call("r5", "document_edit", { documentId, ops: [] }),
							],
						},
					],
					[
						468,
						{
							role: "toolResult",
							toolCallId: "r1",
							toolName: "read",
							durationMs: 12,
							content: [text("const COMPACT_BYTES = 256 * 1024;")],
						},
					],
					[460, { role: "toolResult", toolCallId: "r2", toolName: "bash", durationMs: 8400, content: [text("ok")] }],
					[459, { role: "toolResult", toolCallId: "r3", toolName: "edit", durationMs: 30, content: [text("Updated")] }],
					[
						458,
						{
							role: "toolResult",
							toolCallId: "r4",
							toolName: "document_read",
							content: [text(`${documentId} · text · "Pika 文档：设计说明" · changed 2026-12-24T00:00:00.000Z by the owner`)],
						},
					],
					[
						457,
						{
							role: "toolResult",
							toolCallId: "r5",
							toolName: "document_edit",
							isError: true,
							content: [text("Conflict, nothing was changed: the text is not what was expected.")],
						},
					],
				] as [number, Record<string, unknown>][])
			: []),
		[2, { role: "assistant", content: [call("edit", "document_edit", { documentId, ops: [{ op: "replace_text" }] })] }],
		[1, { role: "toolResult", toolCallId: "edit", toolName: "document_edit", durationMs: 640, content: [text(`Applied: ${SAMPLE_EDIT}`)] }],
		[
			1,
			{
				role: "assistant",
				content: [
					text(
						"代码里有两个条件，满足任意一个就会合并：\n\n| 条件 | 触发 | 说明 |\n| --- | --- | --- |\n| 日志大小 | **256 KB** | 累计超过即合并 |\n| 更新条数 | **500 条** | 达到上限即合并 |\n\n" +
							(messy ? "- 日志累计超过 **256 KB**\n- update 达到 **500 条**\n\n" : "") +
							"`COMPACT_BYTES` 与 `COMPACT_UPDATES` 就在 `log.ts` 里。我已经把这句话改准确，等你确认。",
					),
				],
			},
		],
		[1, { role: "user", content: [text("合并的时候会不会挡住正在编辑的人？")] }],
		[
			1,
			{
				role: "assistant",
				content: [text("不会。快照先写到新的位置，写完才切换。期间收到的 update 会继续追加到日志，编辑的人感觉不到。")],
			},
		],
		[1, { role: "user", content: [text("那 3.2 节的公式也核对一下，S 用真实文档的大小。")] }],
		[
			8,
			{
				role: "assistant",
				content: [text("我先统计现有文档的快照大小，再代入公式。"), call("run", "bash", { command: "du -sh snapshots/*" })],
			},
		],
	];
	const agent = {
		agentId: "atlas",
		sessionId: "sess-atlas",
		rootSessionId: "sess-atlas",
		cwd: CWD,
		name: "完善文档设计说明",
		runState: "running",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		provider: "anthropic",
		model: "claude-opus-5-6",
		thinking: "medium",
		contextUsage: { tokens: 180_000, contextWindow: 1_000_000, percent: 18 },
		pendingRequests: [],
		createdAt: now - 600_000,
		updatedAt: now,
	} as unknown as AgentInfo;
	const entries = messages.map(([ago, message], index) => ({
		id: `docked-${index}`,
		type: "message",
		parentId: index === 0 ? null : `docked-${index - 1}`,
		timestamp: new Date(now - ago * 1000).toISOString(),
		message,
	})) as SessionEntryRecord[];
	return {
		agent,
		thread: {
			agentId: agent.agentId,
			attached: true,
			generation: 1,
			sessionId: agent.sessionId,
			leafId: null,
			entries,
			hasMoreBefore: false,
			resync: false,
			runState: "running",
			streamingMessages: [],
			bashExecutions: [],
			processes: [],
			loadedEntries: {},
			notices: [],
		} as unknown as AgentThreadState,
	};
}

const none = () => {};
const nothing = async () => {};

export function DockedThread({
	documentId,
	messy = false,
	chips,
	onDismissChip,
}: {
	documentId: string;
	messy?: boolean;
	chips?: readonly SurfaceContextChip[];
	onDismissChip?: (id: string) => void;
}) {
	const [now] = useState(() => Date.now());
	const { agent, thread } = useMemo(() => dockedThread({ documentId, now, messy }), [documentId, messy, now]);
	return (
		<AgentThreadView
			node="mac"
			nodeName="mac"
			home="/Users/demo"
			agent={agent}
			thread={thread}
			connected
			clientRole="admin"
			providers={PROVIDERS}
			filePaths={[]}
			onAttach={none}
			onDetach={none}
			onCommand={nothing}
			onRespond={nothing}
			onStop={nothing}
			{...(chips ? { surfaceChips: chips } : {})}
			{...(onDismissChip ? { onDismissSurfaceChip: onDismissChip } : {})}
			compact
			hideHeader
		/>
	);
}

const LINKS: DocumentLinks = {
	id: "doc_sample",
	title: "Pika 文档：设计说明",
	subscribe: () => none,
	placeOf: () => "3. 合并与冲突",
	open: none,
};
const CHIP: SurfaceContextChip = {
	id: "document:sample",
	kind: "document-selection",
	label: "Pika 文档：设计说明 · 2. 四种文档",
	dismissible: true,
};

/** `/__design?preset=docked`: at its widths, and with everything that gets long. */
export function DockedThreadPreview() {
	return (
		<DocumentLinksContext.Provider value={LINKS}>
			<div className="flex min-h-0 flex-1 justify-center gap-6 overflow-x-auto bg-sidebar" data-docked-preview="">
				{[{ width: 360 }, { width: 340, messy: true }, { width: 280 }].map(({ width, messy = false }) => (
					<CompanionAgentPane
						key={width}
						width={width}
						sessions={[{ id: "atlas", label: "完善文档设计说明", detail: "mac", mark: "working" }]}
						activeSessionId="atlas"
						onSelectSession={none}
						onNewSession={none}
						onCollapse={none}
					>
						<DockedThread documentId={LINKS.id} messy={messy} chips={[CHIP]} onDismissChip={none} />
					</CompanionAgentPane>
				))}
			</div>
		</DocumentLinksContext.Provider>
	);
}
