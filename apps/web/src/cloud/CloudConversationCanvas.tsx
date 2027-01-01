import type { AgentThinkingLevel, ServiceTier } from "@pika/protocol";
import {
	AlertTriangle,
	ArrowUp,
	Bookmark,
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Download,
	Ellipsis,
	Globe,
	ImagePlus,
	Lock,
	Play,
	Plug,
	RefreshCw,
	Search,
	Settings,
	Square,
	Wrench,
	X,
} from "lucide-react";
import {
	type ChangeEvent,
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { uiIcon } from "../components/icons";
import { KubaiConversationHero } from "../components/KubaiIcons";
import { Markdown } from "../components/Markdown";
import { QuestionSlip } from "../components/QuestionSlip";
import { StreamingMarkdown } from "../components/StreamingMarkdown";
import { Badge, Callout, ConfirmDialog, cn } from "../components/ui";
import { Button, IconButton } from "../components/ui/button";
import { ComposerFrame, ComposerSubmitButton } from "../components/ui/composer-frame";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { FileInput } from "../components/ui/file-input";
import { Input } from "../components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import { Pressable } from "../components/ui/pressable";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import {
	CLOUD_NODE_ID,
	type CloudConversationDetail,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDeliveryMode,
	type CloudMessageEntry,
	cloudApiSupportsServiceTier,
	DEFAULT_CLOUD_TOOLS,
	isCloudStorageFullCode,
	isOwnersCloudConversation,
	normalizeCloudMessageEntry,
	sanitizeCloudModelMetaHints,
} from "../lib/cloud";
import { classifyImageContent } from "../lib/safe-image";
import type { CloudCapability, LogicalProject } from "../lib/types";
import { ShowSidebarButton, useTopBar } from "../nodes/chrome/SidebarColumn";
import { tip } from "../nodes/chrome/Tooltips";
import type { AgentImage, MagpieQuotaReport } from "../nodes/contract";
import { actionShortcut } from "../nodes/keys";
import { createMemoryMessageDrafts, useMessageDrafts } from "../nodes/message-drafts";
import { useDraftField } from "../nodes/useDraftField";
import {
	ComposerAlertBanner,
	HUD_CLICK_AFTER_HOVER_GUARD_MS,
	HUD_HOVER_OPEN_DELAY_MS,
	HUD_POPOVER_LEAVE_CLOSE_DELAY_MS,
	HUD_SIDE_LEAVE_CLOSE_DELAY_MS,
	HUD_UPWARD_TRAVEL_GRACE_MS,
	LiveCompactContextUsageMeter,
	UnkeptPicture,
} from "../nodes/workspace/ComposerDock";
import { ComposerLanguagePicker } from "../nodes/workspace/ComposerLanguagePicker";
import { ContextTelemetryTrigger, type HudStripPopover } from "../nodes/workspace/hud/HudBezel";
import { inferMaker, MakerLogo, ServiceTierIcon } from "../nodes/workspace/hud/modelIcons";
import { SERVICE_TIERS, TIER_META } from "../nodes/workspace/hud/types";
import { JumpToBottomChip } from "../nodes/workspace/JumpToBottomChip";
import { useUsageStripState } from "../nodes/workspace/hud/UsageStripContext";
import { MessageContextChips } from "../nodes/workspace/MessageContextChips";
import { cleanModelLabel, ModelPickerPopover } from "../nodes/workspace/ModelPickerPopover";
import { findModelMetadata, type HarnessModelProvider, isThinkingLevel, loadModelPreferences } from "../nodes/workspace/modelPreferences";
import { ProjectContextSelector } from "../nodes/workspace/ProjectContextSelector";
import { WorkingRing } from "../nodes/workspace/status";
import { parseSurfaceContextPrefix } from "../nodes/workspace/surfaceContext";
import { ThinkingEffortPicker } from "../nodes/workspace/ThinkingEffortPicker";
import { useDraftLanguage, useHoverTimers } from "../nodes/workspace/threadCanvasHooks";
import { useLoadMoreScrollAnchor, useStickyScroll } from "../nodes/workspace/useStickyScroll";
import { type LiveAgentRef, type LiveLinks, LiveLinksContext, LiveLinksEnabledContext } from "../rich/LiveLinks";
import { cloudUsageTelemetry } from "./usage";
import { CloudDeleteConfirmDialog } from "./CloudDeleteConfirmDialog";
import { CloudStatusDot, cloudStatusLabel } from "./CloudStatusDot";
import { CloudStorageNotice, CLOUD_STORAGE_WARNING_RATIO } from "./CloudStorageNotice";
import {
	CLOUD_MAX_IMAGES,
	type DownscaledCloudImage,
	downscaleCloudImage,
	estimateCloudSendBudget,
	formatCloudKiB,
} from "./imageDownscaler";
import {
	type CloudConversationsController,
	type CloudStreamingState,
	canContinueCloudStatus,
	cloudConversationTitle,
	isActiveCloudStatus,
} from "./useCloudConversations";

const CLOUD_DRAFT_COMPOSER_KEY = "__draft__";

/** Text and pictures are in the draft (`useDraftField`). */
interface CloudComposerBucket {
	imageError: string | null;
	delivery: CloudDeliveryMode;
}

const EMPTY_COMPOSER_BUCKET: CloudComposerBucket = {
	imageError: null,
	delivery: "steer",
};

const CLOUD_TOOL_ITEMS: readonly {
	key: "memory" | "web" | "mcp";
	label: string;
	description: string;
	capability?: CloudCapability;
	Icon: typeof Bookmark;
}[] = [
	{
		key: "memory",
		label: "Memory",
		description: "Recall and save durable facts",
		capability: "memory",
		Icon: Bookmark,
	},
	{
		key: "web",
		label: "Web",
		description: "Search web pages via Magpie",
		capability: "web",
		Icon: Globe,
	},
	{
		key: "mcp",
		label: "MCP",
		description: "Use owner-allowlisted remote Cloud MCP servers",
		Icon: Plug,
	},
];

interface NormalizedBlock {
	kind: "text" | "thinking" | "image" | "tool_call" | "tool_result";
	text?: string;
	mimeType?: string;
	data?: string;
	src?: string;
	name?: string;
	isError?: boolean;
}

function extractMessageRole(rawEntry: CloudMessageEntry): string {
	const entry = normalizeCloudMessageEntry(rawEntry) ?? rawEntry;
	if (entry.type === "compaction" || entry.kind === "pi.compaction") return "compaction";
	const nested = entry.message?.role;
	if (typeof nested === "string") return nested;
	if (typeof entry.role === "string") return entry.role;
	return entry.type || "message";
}

function extractBlocks(rawEntry: CloudMessageEntry): NormalizedBlock[] {
	const entry = normalizeCloudMessageEntry(rawEntry) ?? rawEntry;
	const rawContent = entry.message?.content ?? entry.content;
	if (typeof rawContent === "string") {
		return rawContent ? [{ kind: "text", text: rawContent }] : [];
	}
	if (!Array.isArray(rawContent)) return [];
	const blocks: NormalizedBlock[] = [];
	for (const part of rawContent) {
		if (typeof part === "string") {
			if (part) blocks.push({ kind: "text", text: part });
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		const type = typeof rec.type === "string" ? rec.type : "";
		if (type === "text" && typeof rec.text === "string") {
			blocks.push({ kind: "text", text: rec.text });
		} else if (type === "thinking" && typeof rec.thinking === "string") {
			blocks.push({ kind: "thinking", text: rec.thinking });
		} else if (type === "thinking" && typeof rec.text === "string") {
			blocks.push({ kind: "thinking", text: rec.text });
		} else if (type === "image") {
			blocks.push({
				kind: "image",
				...(typeof rec.mimeType === "string" ? { mimeType: rec.mimeType } : {}),
				...(typeof rec.data === "string" ? { data: rec.data } : {}),
				...(typeof rec.src === "string" ? { src: rec.src } : {}),
			});
		} else if (type === "toolCall" || type === "tool_use") {
			const name = typeof rec.name === "string" ? rec.name : "tool";
			const args = rec.arguments ?? rec.input;
			blocks.push({
				kind: "tool_call",
				name,
				...(args !== undefined ? { text: typeof args === "string" ? args : JSON.stringify(args) } : {}),
			});
		} else if (type === "toolResult" || type === "tool_result") {
			const name = typeof rec.toolName === "string" ? rec.toolName : typeof rec.name === "string" ? rec.name : "tool";
			const text = typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
			blocks.push({
				kind: "tool_result",
				name,
				text,
				isError: Boolean(rec.isError),
			});
		}
	}
	return blocks;
}

function ThinkingDisclosure({ text, live = false }: { text: string; live?: boolean }) {
	const [open, setOpen] = useState(live);
	if (!text.trim()) return null;
	return (
		<div className="mb-2 rounded-sm border border-line bg-soft/60 text-meta" data-cloud-thinking="">
			<Pressable
				variant="row"
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				className="h-7 gap-1.5 px-2.5 text-ui font-medium text-muted hover:text-ink"
			>
				{open ? <ChevronDown {...uiIcon(14)} /> : <ChevronRight {...uiIcon(14)} />}
				<span>{live ? "Thinking…" : "Thought process"}</span>
			</Pressable>
			{open && <div className="border-t border-line px-3 py-2 text-meta whitespace-pre-wrap text-muted">{text}</div>}
		</div>
	);
}

function CloudTranscriptEntry({ entry }: { entry: CloudMessageEntry }) {
	const role = extractMessageRole(entry);
	if (role === "compaction") {
		return (
			<div className="my-3 flex items-center gap-3 text-meta text-subtle" data-cloud-entry-compaction={entry.id}>
				<span className="h-px flex-1 bg-line" />
				<span className="shrink-0">Context compacted</span>
				<span className="h-px flex-1 bg-line" />
			</div>
		);
	}

	const blocks = extractBlocks(entry);
	const errorText = typeof entry.message?.errorMessage === "string" ? entry.message.errorMessage : undefined;

	if (role === "user") {
		const texts = blocks.filter((b) => b.kind === "text" && b.text).map((b) => b.text!);
		const parsed = parseSurfaceContextPrefix(texts.join("\n"));
		const images = blocks.filter((b) => b.kind === "image");
		const media = images.length > 0 && (
			<div className={cn("flex flex-wrap gap-2", (parsed.text || parsed.chips.length > 0) && "mt-2")}>
				{images.map((img, idx) => {
					const classified = classifyImageContent({
						...(img.src ? { src: img.src } : {}),
						...(img.data ? { data: img.data } : {}),
						...(img.mimeType ? { mimeType: img.mimeType } : {}),
					});
					if (classified.kind !== "allowed") return null;
					return (
						<img
							key={idx}
							src={classified.src}
							alt="User attachment"
							className="max-h-[180px] max-w-[240px] rounded-sm border border-line object-contain"
						/>
					);
				})}
			</div>
		);
		return (
			<QuestionSlip
				text={parsed.text}
				chips={parsed.chips.length > 0 ? <MessageContextChips chips={parsed.chips} /> : undefined}
				media={media}
				attrs={{ "data-cloud-message-role": "user", "data-cloud-entry-id": entry.id }}
			/>
		);
	}

	if (role === "toolResult") {
		const toolName = typeof entry.message?.toolName === "string" ? entry.message.toolName : "Tool result";
		const isError = Boolean(entry.message?.isError);
		const summary = blocks
			.map((b) => b.text ?? "")
			.filter(Boolean)
			.join("\n");
		return (
			<div
				className={cn(
					"rounded-sm border px-3 py-2 text-meta",
					isError ? "border-red/25 bg-red-soft text-red" : "border-line bg-soft/50 text-muted",
				)}
				data-cloud-message-role="toolResult"
				data-cloud-entry-id={entry.id}
			>
				<div className="flex items-center gap-1.5 font-medium text-ink">
					<Wrench {...uiIcon(14)} className="text-subtle" />
					<span>{toolName}</span>
					{isError && <Badge variant="red">Error</Badge>}
				</div>
				{summary && (
					<pre className="mt-1 max-h-[140px] overflow-auto font-mono text-meta whitespace-pre-wrap break-words text-muted">{summary}</pre>
				)}
			</div>
		);
	}

	if (role === "assistant") {
		const thinking = blocks
			.filter((b) => b.kind === "thinking" && b.text)
			.map((b) => b.text!)
			.join("\n");
		const text = blocks
			.filter((b) => b.kind === "text" && b.text)
			.map((b) => b.text!)
			.join("\n\n");
		const toolCalls = blocks.filter((b) => b.kind === "tool_call");
		if (!thinking && !text && toolCalls.length === 0 && !errorText) return null;
		return (
			<div className="min-w-0 space-y-2 text-read text-ink" data-cloud-message-role="assistant" data-cloud-entry-id={entry.id}>
				{thinking && <ThinkingDisclosure text={thinking} />}
				{toolCalls.length > 0 && (
					<div className="flex flex-wrap gap-1.5">
						{toolCalls.map((call, idx) => (
							<span
								key={idx}
								className="inline-flex items-center gap-1.5 rounded-xs border border-line bg-soft px-2 py-0.5 font-mono text-meta text-muted"
							>
								<Wrench {...uiIcon(14)} />
								<span>{call.name}</span>
							</span>
						))}
					</div>
				)}
				{text && (
					<div className="prose-reading min-w-0">
						<Markdown text={text} />
					</div>
				)}
				{errorText && (
					<div role="alert" className="rounded-sm border border-red/25 bg-red-soft px-3 py-2 text-meta text-red">
						{errorText}
					</div>
				)}
			</div>
		);
	}

	return null;
}

function LiveCloudStream({ streaming, running }: { streaming: CloudStreamingState; running: boolean }) {
	const hasContent = Boolean(streaming.text || streaming.thinking || streaming.activeTools.length > 0);
	if (!running && !hasContent) return null;
	return (
		<div className="min-w-0 space-y-2 text-read text-ink" data-cloud-streaming="">
			{streaming.thinking && <ThinkingDisclosure text={streaming.thinking} live />}
			{streaming.activeTools.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5" data-cloud-active-tools="">
					{streaming.activeTools.map((tool) => (
						<span
							key={tool.id}
							data-cloud-active-tool={tool.id}
							data-cloud-tool-status={tool.status}
							aria-label={`${tool.name}: ${tool.status === "error" ? "failed" : tool.status === "done" ? "succeeded" : "running"}`}
							className={cn(
								"inline-flex items-center gap-1.5 rounded-xs border px-2 py-0.5 font-mono text-meta",
								tool.status === "error"
									? "border-red/25 bg-red-soft text-red"
									: tool.status === "done"
										? "border-line bg-soft text-muted"
										: "border-line-strong bg-raised text-ink",
							)}
						>
							{tool.status === "running" ? (
								<WorkingRing size={14} />
							) : tool.status === "error" ? (
								<AlertTriangle {...uiIcon(14)} />
							) : (
								<Check {...uiIcon(14)} />
							)}
							<span>{tool.name}</span>
							{tool.status === "error" && <span className="font-sans text-meta font-medium">failed</span>}
						</span>
					))}
				</div>
			)}
			{streaming.text ? (
				<div className="prose-reading min-w-0">
					<StreamingMarkdown text={streaming.text} streaming />
				</div>
			) : (
				running && (
					<div className="flex items-center gap-2 text-meta text-subtle" role="status">
						<WorkingRing size={14} />
						<span>Thinking…</span>
					</div>
				)
			)}
		</div>
	);
}

/**
 * Validates a candidate `(provider, modelId)` preference against the live `/api/v1/cloud/models`
 * catalog, reusing it ONLY when it matches a configured Cloud provider and model; otherwise falls
 * back cleanly to the first available Cloud model (preventing Node-only preferences like `anthropic/...`
 * from creating unroutable Cloud conversations).
 */
export function resolveCloudDraftModel(
	providers: readonly HarnessModelProvider[],
	candidate?: { provider?: string; modelId?: string },
): { provider?: string; modelId?: string } {
	const configuredProviders = providers.filter((p) => p.configured && p.models.length > 0);
	if (configuredProviders.length === 0) return {};
	const candProvider = candidate?.provider?.trim();
	const candModel = candidate?.modelId?.trim();
	if (candProvider && candModel) {
		const matchedProvider =
			configuredProviders.find((p) => p.providerId === candProvider) ??
			configuredProviders.find((p) => p.providerId.toLowerCase() === candProvider.toLowerCase());
		if (matchedProvider) {
			const matchedModel = matchedProvider.models.find((m) => m.id === candModel);
			if (matchedModel) {
				return { provider: matchedProvider.providerId, modelId: matchedModel.id };
			}
		}
	}
	const firstProvider = configuredProviders[0]!;
	const firstModel = firstProvider.models[0]!;
	return { provider: firstProvider.providerId, modelId: firstModel.id };
}

export interface CloudConversationCanvasProps {
	ctrl: CloudConversationsController;
	logicalProjects?: readonly LogicalProject[];
	onOpenProjectManager?: () => void;
	onOpenCloudSettings?: () => void;
	onQuickOpen?: () => void;
	/** Optional image downscaler override (for deterministic tests). */
	downscaleImage?: typeof downscaleCloudImage;
	/** Every Agent this client knows, by id, for live links in an answer. */
	liveAgents?: ReadonlyMap<string, LiveAgentRef>;
	/** Opens the thread of an Agent named in an answer. */
	onOpenAgent?: (agentId: string) => void;
}

export function CloudConversationCanvas({
	ctrl,
	logicalProjects,
	onOpenProjectManager,
	onOpenCloudSettings,
	onQuickOpen,
	downscaleImage = downscaleCloudImage,
	liveAgents,
	onOpenAgent,
}: CloudConversationCanvasProps) {
	const topBar = useTopBar();
	const isDraft = ctrl.draftMode || !ctrl.selectedId;
	const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
	const links = useMemo<LiveLinks>(
		() => ({
			...(liveAgents ? { agent: (id: string) => liveAgents.get(id) } : {}),
			...(liveAgents && onOpenAgent
				? {
						openAgent: (id: string) => {
							const found = liveAgents.get(id);
							if (found) onOpenAgent(found.agent.agentId);
						},
					}
				: {}),
		}),
		[liveAgents, onOpenAgent],
	);
	const activeConversationId = !isDraft ? ctrl.selectedId : undefined;
	const activeComposerKey = isDraft ? CLOUD_DRAFT_COMPOSER_KEY : (ctrl.selectedId ?? CLOUD_DRAFT_COMPOSER_KEY);
	const detail: CloudConversationDetail | undefined = !isDraft && ctrl.activeDetail?.id === ctrl.selectedId ? ctrl.activeDetail : undefined;
	const detailFailed = !isDraft && !detail && !ctrl.loadingDetail && Boolean(ctrl.actionError);
	const detailLoading = !isDraft && !detail && !detailFailed;
	const providers: readonly HarnessModelProvider[] = ctrl.models?.providers ?? [];
	const capabilities = ctrl.capabilities;
	const isSealed = detail?.lifecycleState === "sealed";
	const isSealPending = Boolean(detail?.sealPending) && !isSealed;
	const isDrainMode = ctrl.drainMode;
	const isPausedExec = ctrl.pauseExec;
	const acceptsNew = ctrl.acceptNew;
	const canSeal = ctrl.canSeal;
	const isReadOnly = isSealed || isSealPending || isDrainMode || isPausedExec || !acceptsNew;
	const requiresVerifiedExport = isSealed || isSealPending || isDrainMode;
	const verifiedReceipt = detail ? ctrl.verifiedExports[detail.id] : undefined;
	const hasVerifiedExport = Boolean(detail && isSealed && ctrl.hasVerifiedExport(detail));
	const deleteBlockedByExport = Boolean(detail && requiresVerifiedExport && !hasVerifiedExport);
	const running = isActiveCloudStatus(detail?.status);
	const hasActiveStreaming = Boolean(
		ctrl.streaming.text || ctrl.streaming.thinking || ctrl.streaming.activeTools.some((t) => t.status === "running"),
	);
	const isQueuedWithoutActiveRun = Boolean(detail && detail.status === "queued" && !hasActiveStreaming);
	const canContinue = Boolean(
		detail && !isReadOnly && (detail.status === "queued" ? !hasActiveStreaming : canContinueCloudStatus(detail.status)),
	);
	const imagesEnabled = capabilities.has("images");

	// A conversation that is not started has one draft. It goes to the new one only when that was made and did not take the message.
	const [memory] = useState(createMemoryMessageDrafts);
	const drafts = useMessageDrafts() ?? memory;
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const composerWrapRef = useRef<HTMLDivElement>(null);
	const {
		field,
		text: draft,
		images: keptImages,
		textRef,
		imagesRef,
		composingRef,
		loading: picturesLoading,
		setLocalText,
		setLocalImages,
		followStored,
		write: writeDraft,
		keep: keepDraft,
		empty: emptyDraft,
	} = useDraftField({ drafts, place: { node: CLOUD_NODE_ID, conversation: isDraft ? "new" : activeComposerKey }, area: textareaRef });
	// Only this composer writes drafts of cloud conversations, and its pictures come from the downscaler.
	const images = keptImages as DownscaledCloudImage[];
	const setText = (next: string) => {
		setLocalText(next);
		keepDraft(next, imagesRef.current);
	};
	const setImages = (change: (prev: AgentImage[]) => AgentImage[]) => {
		const next = change(imagesRef.current);
		setLocalImages(next);
		keepDraft(textRef.current, next);
	};

	// Per-conversation isolated composer buckets + monotonic generation guards
	// so switching conversations never leaks async downscaled images.
	const [composerByKey, setComposerByKey] = useState<Record<string, CloudComposerBucket>>({});
	const [processingByKey, setProcessingByKey] = useState<Record<string, number>>({});
	const [dragActive, setDragActive] = useState(false);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const [usagePopover, setUsagePopover] = useState<HudStripPopover>(null);
	const [modelOpenedByHover, setModelOpenedByHover] = useState(false);
	const [modelTriggerEl, setModelTriggerEl] = useState<HTMLDivElement | null>(null);
	const [cloudQuota, setCloudQuota] = useState<MagpieQuotaReport | undefined>(undefined);
	const openedByHoverAtRef = useRef(0);
	const modelHover = useHoverTimers();
	const [renaming, setRenaming] = useState(false);
	const [renameDraft, setRenameDraft] = useState("");
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [confirmSeal, setConfirmSeal] = useState(false);
	const [confirmExternalTool, setConfirmExternalTool] = useState<{
		conversationId: string;
		tool: "web" | "mcp";
	} | null>(null);

	const activeComposerKeyRef = useRef<string>(activeComposerKey);
	activeComposerKeyRef.current = activeComposerKey;
	const nextGenRef = useRef(1);
	// Invalidates in-flight async image downscaling on switch-away or submit (NOT while typing text in the same conversation).
	const attachmentGenByKeyRef = useRef<Record<string, number>>({});
	const getAttachmentGen = (key: string): number => {
		let cur = attachmentGenByKeyRef.current[key];
		if (cur === undefined) {
			cur = ++nextGenRef.current;
			attachmentGenByKeyRef.current[key] = cur;
		}
		return cur;
	};
	const bumpAttachmentGen = (key: string): number => {
		const next = ++nextGenRef.current;
		attachmentGenByKeyRef.current[key] = next;
		return next;
	};

	const activeBucket = composerByKey[activeComposerKey] ?? EMPTY_COMPOSER_BUCKET;
	const imageError = activeBucket.imageError;
	const delivery = activeBucket.delivery;
	const processingImages = (processingByKey[activeComposerKey] ?? 0) > 0;

	const updateBucket = (key: string, updater: (prev: CloudComposerBucket) => CloudComposerBucket) => {
		setComposerByKey((prevMap) => {
			const prev = prevMap[key] ?? EMPTY_COMPOSER_BUCKET;
			const next = updater(prev);
			if (next === prev) return prevMap;
			return { ...prevMap, [key]: next };
		});
	};

	const [draftLanguage, setDraftLanguage] = useDraftLanguage();
	const [draftTools, setDraftTools] = useState<CloudConversationTools>(() => ({ ...DEFAULT_CLOUD_TOOLS }));
	const storedPrefModelRef = useRef<{ provider?: string; modelId?: string } | undefined>(undefined);
	const userSelectedDraftModelRef = useRef(false);
	const retryDeliveryRef = useRef<{ conversationId: string; delivery: CloudDeliveryMode } | null>(null);
	const [draftModel, setDraftModel] = useState<{
		provider?: string;
		modelId?: string;
		thinking?: AgentThinkingLevel;
		serviceTier?: ServiceTier;
	}>(() => {
		const prefs = loadModelPreferences();
		storedPrefModelRef.current = prefs.lastModel ? { provider: prefs.lastModel.provider, modelId: prefs.lastModel.modelId } : undefined;
		const resolved = resolveCloudDraftModel(providers, storedPrefModelRef.current);
		return {
			...(resolved.provider ? { provider: resolved.provider } : {}),
			...(resolved.modelId ? { modelId: resolved.modelId } : {}),
			thinking: isThinkingLevel(prefs.lastThinking) ? prefs.lastThinking : "medium",
			serviceTier: prefs.lastServiceTier ?? "standard",
		};
	});

	const fileInputRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const cloudLoaded = isDraft || (!detailLoading && !detailFailed && !ctrl.loadingDetail);
	useLoadMoreScrollAnchor(scrollRef, ctrl.messages[0]?.id ?? null, ctrl.messages.length, activeConversationId ?? null);
	const { isDetached, hasUnread, scrollToBottom, onContentMutate } = useStickyScroll({
		scrollRef,
		contentRef,
		threadKey: isDraft ? "cloud:draft" : activeConversationId,
		enabled: cloudLoaded,
	});

	const openModelPicker = useCallback(
		(byHover: boolean) => {
			modelHover.cancelClose();
			modelHover.cancelOpen();
			setUsagePopover(null);
			setModelOpenedByHover(byHover);
			openedByHoverAtRef.current = byHover ? performance.now() : 0;
			setModelPickerOpen(true);
		},
		[modelHover],
	);

	const closeModelPicker = useCallback(() => {
		modelHover.cancelClose();
		modelHover.cancelOpen();
		openedByHoverAtRef.current = 0;
		setModelOpenedByHover(false);
		setModelPickerOpen(false);
	}, [modelHover]);

	const scheduleModelClose = useCallback(
		(delayMs: number) => modelHover.scheduleClose(delayMs, closeModelPicker),
		[closeModelPicker, modelHover],
	);

	const handleModelTriggerClick = useCallback(() => {
		if (isReadOnly) return;
		if (modelPickerOpen) {
			if (modelOpenedByHover && performance.now() - openedByHoverAtRef.current < HUD_CLICK_AFTER_HOVER_GUARD_MS) {
				setModelOpenedByHover(false);
				openedByHoverAtRef.current = 0;
				return;
			}
			closeModelPicker();
			return;
		}
		openModelPicker(false);
	}, [closeModelPicker, isReadOnly, modelOpenedByHover, modelPickerOpen, openModelPicker]);

	const hasConfiguredCloudMagpie = useMemo(() => providers.some((p) => p.providerId === "magpie" && p.configured), [providers]);

	useEffect(() => {
		if (!hasConfiguredCloudMagpie) {
			setCloudQuota(undefined);
			return;
		}
		if (!modelPickerOpen || !ctrl.fetchQuota) return;
		const controller = new AbortController();
		void ctrl
			.fetchQuota(controller.signal)
			.then((report) => {
				if (!controller.signal.aborted && report) setCloudQuota(report);
			})
			.catch(() => {
				// Degrade silently when Cloud quota is unavailable or N-1 server lacks `/api/v1/cloud/quota`.
			});
		return () => controller.abort();
	}, [ctrl.fetchQuota, hasConfiguredCloudMagpie, modelPickerOpen]);

	// Validate draft model against live `/api/v1/cloud/models`; fall back cleanly to first available Cloud model.
	useEffect(() => {
		setDraftModel((prev) => {
			const candidate = userSelectedDraftModelRef.current
				? {
						...(prev.provider ? { provider: prev.provider } : {}),
						...(prev.modelId ? { modelId: prev.modelId } : {}),
					}
				: storedPrefModelRef.current;
			const resolved = resolveCloudDraftModel(providers, candidate);
			if (prev.provider === resolved.provider && prev.modelId === resolved.modelId) {
				return prev;
			}
			const next: {
				provider?: string;
				modelId?: string;
				thinking?: AgentThinkingLevel;
				serviceTier?: ServiceTier;
			} = { ...prev };
			if (resolved.provider) next.provider = resolved.provider;
			else delete next.provider;
			if (resolved.modelId) next.modelId = resolved.modelId;
			else delete next.modelId;
			return next;
		});
	}, [providers]);

	// Reset transient dialogs/drag overlays and cancel in-flight image downscales for the conversation we left.
	const prevComposerKeyRef = useRef<string>(activeComposerKey);
	useEffect(() => {
		if (prevComposerKeyRef.current !== activeComposerKey) {
			bumpAttachmentGen(prevComposerKeyRef.current);
			prevComposerKeyRef.current = activeComposerKey;
			setDragActive(false);
			closeModelPicker();
			setUsagePopover(null);
			setRenaming(false);
			setConfirmDelete(false);
			setConfirmSeal(false);
			setConfirmExternalTool(null);
		}
	}, [activeComposerKey, closeModelPicker]);

	useEffect(() => {
		const el = composerWrapRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let narrow: boolean | null = null;
		const update = (w: number) => {
			const next = w > 0 && w < 480;
			if (narrow !== null && narrow !== next) setUsagePopover(null);
			narrow = next;
		};
		update(el.getBoundingClientRect().width);
		const ro = new ResizeObserver((entries) => update(entries[0]?.contentRect.width ?? el.getBoundingClientRect().width));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	// Keep transcript scrolled near bottom as new messages/stream arrive.
	const lastMessage = ctrl.messages[ctrl.messages.length - 1];
	const tailSignal = useMemo(() => (lastMessage ? JSON.stringify(lastMessage) : ""), [lastMessage]);
	const transcriptScrollSignal = `${tailSignal}:${ctrl.streaming.text.length}:${ctrl.streaming.thinking.length}`;
	const prevTranscriptRef = useRef<{ key: string; signal: string; loaded: boolean } | null>(null);
	useEffect(() => {
		const key = activeConversationId ?? (isDraft ? "cloud:draft" : "");
		const prev = prevTranscriptRef.current;
		prevTranscriptRef.current = { key, signal: transcriptScrollSignal, loaded: cloudLoaded };
		if (cloudLoaded && prev?.loaded && prev.key === key && prev.signal !== transcriptScrollSignal) onContentMutate();
	}, [activeConversationId, cloudLoaded, isDraft, transcriptScrollSignal, onContentMutate]);

	const activeProvider = detail?.provider ?? draftModel.provider;
	const activeModelId = detail?.model ?? draftModel.modelId;
	const activeThinking: AgentThinkingLevel = detail?.thinking ?? draftModel.thinking ?? "medium";
	const activeServiceTier: ServiceTier = detail?.serviceTier ?? draftModel.serviceTier ?? "standard";
	const activeLanguage = detail ? (detail.language ?? undefined) : draftLanguage;
	const activeTools: CloudConversationTools = detail?.tools ?? draftTools;
	const dataAccessMode: CloudDataAccessMode = detail?.dataAccessMode ?? "unrestricted";

	const activeModelMeta = useMemo(
		() => findModelMetadata(providers, activeProvider, activeModelId),
		[activeModelId, activeProvider, providers],
	);
	const activeModelApi = useMemo(() => {
		const models = ctrl.models?.models ?? [];
		const exact = activeModelId
			? models.find((m) => m.id === activeModelId && (!activeProvider || m.provider === activeProvider))
			: undefined;
		if (exact?.api) return exact.api;
		if (activeProvider) {
			const fromProvider = ctrl.models?.providerApis?.[activeProvider];
			if (fromProvider) return fromProvider;
			const sameProviderModel = models.find((m) => m.provider === activeProvider && m.api);
			if (sameProviderModel?.api) return sameProviderModel.api;
		}
		return undefined;
	}, [activeModelId, activeProvider, ctrl.models?.models, ctrl.models?.providerApis]);
	const supportsServiceTier = cloudApiSupportsServiceTier(activeModelApi);
	const activeCleanModel = useMemo(
		() => cleanModelLabel(activeModelMeta?.modelName, activeModelId, undefined, activeModelMeta?.contextWindow),
		[activeModelId, activeModelMeta?.contextWindow, activeModelMeta?.modelName],
	);
	const activeMaker = inferMaker(activeProvider, activeModelId);
	const usageStrip = useUsageStripState();
	const cloudTelemetry = useMemo(() => cloudUsageTelemetry(detail?.usage), [detail?.usage]);

	useEffect(() => {
		setUsagePopover(null);
	}, [usageStrip.open]);

	const activeContextWindow = activeModelMeta?.contextWindow ?? detail?.contextUsage?.contextWindow;
	const activeMaxTokens = activeModelMeta?.maxTokens;
	const wireBudget = useMemo(
		() =>
			estimateCloudSendBudget({
				message: draft,
				images,
				queued: running,
				contextWindow: activeContextWindow,
				maxTokens: activeMaxTokens,
				existingContextTokens: detail?.contextUsage?.tokens,
				pendingInboxCount: detail?.pendingInboxCount,
				pendingInboxBytes: ctrl.pendingInboxBytes,
			}),
		[
			activeContextWindow,
			activeMaxTokens,
			ctrl.pendingInboxBytes,
			detail?.contextUsage?.tokens,
			detail?.pendingInboxCount,
			draft,
			images,
			running,
		],
	);

	const addImageFiles = async (files: FileList | File[]) => {
		if (!imagesEnabled) return;
		const list = [...files].filter((f) => f.type.startsWith("image/"));
		if (list.length === 0) return;
		const targetKey = activeComposerKeyRef.current;
		const opGen = getAttachmentGen(targetKey);
		const remaining = CLOUD_MAX_IMAGES - imagesRef.current.length;
		if (remaining <= 0) {
			updateBucket(targetKey, (prev) => ({
				...prev,
				imageError: `At most ${CLOUD_MAX_IMAGES} images per Cloud message.`,
			}));
			return;
		}
		updateBucket(targetKey, (prev) => ({ ...prev, imageError: null }));
		setProcessingByKey((prev) => ({ ...prev, [targetKey]: (prev[targetKey] ?? 0) + 1 }));
		try {
			const nextBatch: DownscaledCloudImage[] = [];
			for (const file of list.slice(0, remaining)) {
				const downscaled = await downscaleImage(file);
				if (activeComposerKeyRef.current !== targetKey || attachmentGenByKeyRef.current[targetKey] !== opGen) {
					return;
				}
				nextBatch.push(downscaled);
			}
			if (activeComposerKeyRef.current !== targetKey || attachmentGenByKeyRef.current[targetKey] !== opGen) {
				return;
			}
			setImages((prev) => [...prev, ...nextBatch].slice(0, CLOUD_MAX_IMAGES));
			updateBucket(targetKey, (prev) => ({
				...prev,
				imageError: list.length > remaining ? `Only ${CLOUD_MAX_IMAGES} images can be attached per Cloud message.` : prev.imageError,
			}));
		} catch (cause) {
			if (activeComposerKeyRef.current === targetKey && attachmentGenByKeyRef.current[targetKey] === opGen) {
				updateBucket(targetKey, (prev) => ({
					...prev,
					imageError: cause instanceof Error ? cause.message : String(cause),
				}));
			}
		} finally {
			setProcessingByKey((prev) => {
				const cur = prev[targetKey] ?? 0;
				if (cur <= 1) {
					const { [targetKey]: _, ...rest } = prev;
					return rest;
				}
				return { ...prev, [targetKey]: cur - 1 };
			});
		}
	};

	const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const files = event.target.files;
		if (files && files.length > 0) void addImageFiles(files);
		event.target.value = "";
	};

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		if (!imagesEnabled) return;
		const files = [...event.clipboardData.items]
			.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
			.map((item) => item.getAsFile())
			.filter((file): file is File => file !== null);
		if (files.length > 0) {
			event.preventDefault();
			void addImageFiles(files);
		}
	};

	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		event.preventDefault();
		setDragActive(false);
		if (!imagesEnabled || isReadOnly) return;
		if (event.dataTransfer.files.length > 0) {
			void addImageFiles(event.dataTransfer.files);
		}
	};

	const resolveDiscoveredModelHints = (provider: string | undefined, modelId: string | undefined) => {
		const meta = findModelMetadata(providers, provider, modelId);
		const catalogModels = ctrl.models?.models ?? [];
		const exact = modelId ? catalogModels.find((m) => m.id === modelId && (!provider || m.provider === provider)) : undefined;
		const providerApi = provider
			? (ctrl.models?.providerApis?.[provider] ?? catalogModels.find((m) => m.provider === provider && m.api)?.api)
			: undefined;
		return sanitizeCloudModelMetaHints({
			contextWindow: meta?.contextWindow ?? exact?.contextWindow,
			maxTokens: meta?.maxTokens ?? exact?.maxTokens,
			api: exact?.api ?? providerApi,
		});
	};

	const handleSelectModel = (provider: string, modelId: string, serviceTier?: ServiceTier, thinking?: AgentThinkingLevel) => {
		if (isDraft) {
			userSelectedDraftModelRef.current = true;
			setDraftModel((prev) => ({
				...prev,
				provider,
				modelId,
				...(serviceTier ? { serviceTier } : {}),
				...(thinking ? { thinking } : {}),
			}));
			return;
		}
		if (!detail || detail.id !== ctrl.selectedId || isReadOnly) return;
		const hints = resolveDiscoveredModelHints(provider, modelId);
		void ctrl.patchConversation(detail.id, {
			provider,
			model: modelId,
			...hints,
			...(serviceTier ? { serviceTier } : {}),
			...(thinking ? { thinking } : {}),
		});
	};

	const handleThinkingChange = (level: AgentThinkingLevel) => {
		if (isDraft) {
			setDraftModel((prev) => ({ ...prev, thinking: level }));
			return;
		}
		if (!detail || detail.id !== ctrl.selectedId || isReadOnly) return;
		void ctrl.patchConversation(detail.id, { thinking: level });
	};

	const handleServiceTierChange = (tier: ServiceTier) => {
		if (isDraft) {
			setDraftModel((prev) => ({ ...prev, serviceTier: tier }));
			return;
		}
		if (!detail || detail.id !== ctrl.selectedId || isReadOnly) return;
		void ctrl.patchConversation(detail.id, { serviceTier: tier });
	};

	const handleLanguageChange = (language: string | undefined) => {
		if (isDraft) {
			setDraftLanguage(language);
			return;
		}
		if (!detail || detail.id !== ctrl.selectedId || isReadOnly) return;
		void ctrl.patchConversation(detail.id, { language: language ?? null });
	};

	const handleToggleTool = (key: "memory" | "web" | "mcp") => {
		const nextVal = !activeTools[key];
		if (isDraft) {
			setDraftTools((prev) => {
				if (nextVal && (key === "web" || key === "mcp")) {
					return { ...prev, [key]: true, memory: false };
				}
				if (nextVal && key === "memory") {
					return { ...prev, memory: true, web: false, mcp: false };
				}
				return { ...prev, [key]: nextVal };
			});
			return;
		}
		if (!detail || detail.id !== ctrl.selectedId || isReadOnly) return;
		if (nextVal && (key === "web" || key === "mcp") && dataAccessMode === "unrestricted") {
			setConfirmExternalTool({ conversationId: detail.id, tool: key });
			return;
		}
		void ctrl.patchConversation(detail.id, { tools: { ...activeTools, [key]: nextVal } });
	};

	const storageRatio =
		detail?.storageBytes !== undefined && detail.storageLimitBytes !== undefined ? detail.storageBytes / detail.storageLimitBytes : 0;
	const storageFull = ctrl.storageFull === true || storageRatio >= 1;
	const showStorageNotice = Boolean(detail) && !isReadOnly && (storageFull || storageRatio >= CLOUD_STORAGE_WARNING_RATIO);
	const canContinueElsewhere = Boolean(ctrl.continueInNewConversation && detail && isOwnersCloudConversation(detail));
	const [continuing, setContinuing] = useState(false);
	const continuingRef = useRef(false);

	const handleContinueElsewhere = async () => {
		if (!detail || !ctrl.continueInNewConversation || continuingRef.current) return;
		continuingRef.current = true;
		setContinuing(true);
		const source = detail;
		try {
			const made = await ctrl
				.continueInNewConversation(source.id, {
					...resolveDiscoveredModelHints(source.provider ?? undefined, source.model ?? undefined),
					...(supportsServiceTier && source.serviceTier ? { serviceTier: source.serviceTier } : {}),
				})
				.catch(() => undefined); // The controller shows why.
			if (!made) return;
			const { conversation, carryOver } = made;
			const stillHere = activeComposerKeyRef.current === source.id;
			if (stillHere) writeDraft();
			// What was typed here and not sent goes along.
			const from = drafts.field({ node: CLOUD_NODE_ID, conversation: source.id });
			const unsent = from.read();
			const to = drafts.field({ node: CLOUD_NODE_ID, conversation: conversation.id });
			to.write([carryOver, unsent.text].filter((part) => part.trim()).join("\n\n"), unsent.images);
			from.write("", []);
			if (stillHere) ctrl.selectConversation(conversation.id);
		} finally {
			continuingRef.current = false;
			setContinuing(false);
		}
	};

	const activeToolsCount = (activeTools.memory ? 1 : 0) + (activeTools.web ? 1 : 0) + (activeTools.mcp ? 1 : 0);

	const canSubmit =
		!isReadOnly &&
		!detailLoading &&
		!detailFailed &&
		!ctrl.sending &&
		!processingImages &&
		picturesLoading === 0 &&
		!wireBudget.exceeds &&
		(draft.trim().length > 0 || images.length > 0);

	const handleSubmit = async () => {
		if (!canSubmit) return;
		const targetKey = activeComposerKeyRef.current;
		bumpAttachmentGen(targetKey);
		const text = draft.trim();
		const attached = images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
		const submitDelivery: CloudDeliveryMode =
			!isDraft && detail && retryDeliveryRef.current?.conversationId === detail.id
				? retryDeliveryRef.current.delivery
				: running
					? delivery
					: "prompt";
		emptyDraft();
		const sending = field?.send(draft, images, new Set());
		setLocalText("");
		setLocalImages([]);
		updateBucket(targetKey, (prev) => ({ ...prev, imageError: null }));
		try {
			if (isDraft) {
				const hints = resolveDiscoveredModelHints(draftModel.provider, draftModel.modelId);
				await ctrl.createAndSend({
					message: text,
					...(sending?.id ? { requestId: sending.id } : {}),
					...(attached.length > 0 ? { images: attached } : {}),
					...(draftModel.provider ? { provider: draftModel.provider } : {}),
					...(draftModel.modelId ? { model: draftModel.modelId } : {}),
					...hints,
					...(draftModel.thinking ? { thinking: draftModel.thinking } : {}),
					...(supportsServiceTier && draftModel.serviceTier ? { serviceTier: draftModel.serviceTier } : {}),
					...(draftLanguage ? { language: draftLanguage } : {}),
					...(draftProjectId ? { projectId: draftProjectId } : {}),
					tools: draftTools,
				});
			} else if (detail && detail.id === ctrl.selectedId) {
				await ctrl.sendMessage({
					message: text,
					...(sending?.id ? { requestId: sending.id } : {}),
					...(attached.length > 0 ? { images: attached } : {}),
					delivery: submitDelivery,
				});
				if (activeComposerKeyRef.current === detail.id) onContentMutate({ forcePin: true });
				if (retryDeliveryRef.current?.conversationId === detail.id) {
					retryDeliveryRef.current = null;
				}
			} else {
				return sending?.failed();
			}
			sending?.taken();
		} catch (cause) {
			if (!isDraft && detail && activeComposerKeyRef.current === detail.id) {
				retryDeliveryRef.current = { conversationId: detail.id, delivery: submitDelivery };
			}
			// The conversation was created, and is open now, but the server refused its first message: the draft is for it.
			const transitionedId =
				isDraft && cause && typeof cause === "object" && "cloudTransitionedConversationId" in cause
					? (cause as { cloudTransitionedConversationId?: string }).cloudTransitionedConversationId
					: undefined;
			sending?.failed(transitionedId ? { node: CLOUD_NODE_ID, conversation: transitionedId } : undefined);
		}
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void handleSubmit();
		}
	};

	const commitRename = () => {
		if (!detail || detail.id !== ctrl.selectedId) return;
		const trimmed = renameDraft.trim();
		setRenaming(false);
		if (!trimmed || trimmed === (detail.name ?? "")) return;
		void ctrl.patchConversation(detail.id, { name: trimmed });
	};

	const activeExportNotice =
		ctrl.exportNotice && activeConversationId && ctrl.exportNotice.conversationId === activeConversationId ? ctrl.exportNotice : null;

	const title = detail
		? cloudConversationTitle(detail)
		: !isDraft
			? ctrl.activeSummary
				? cloudConversationTitle(ctrl.activeSummary)
				: "Loading conversation…"
			: "New Conversation";
	const showCloudMagpieCta =
		ctrl.actionErrorCode === "magpie_cloud_unconfigured" ||
		Boolean(ctrl.actionError && /magpie_cloud_unconfigured|cloud magpie|magpie gateway/i.test(ctrl.actionError));

	return (
		<section
			className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink"
			aria-label="Cloud Conversation"
			data-cloud-conversation-canvas=""
			data-cloud-conversation-id={detail?.id ?? "draft"}
			data-face-ground="page"
		>
			{/* Calm top header bar */}
			<header
				className={cn("flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line pr-3.5", topBar.className ?? "pl-4")}
				{...topBar.attrs}
			>
				<div className="flex min-w-0 items-center gap-2">
					<ShowSidebarButton />
					{detail ? (
						<CloudStatusDot status={detail.status} lifecycleState={detail.lifecycleState} size={14} />
					) : (
						<Cloud {...uiIcon(14)} className="shrink-0 text-muted" />
					)}

					{detail && renaming ? (
						<form
							onSubmit={(event) => {
								event.preventDefault();
								commitRename();
							}}
							className="flex items-center gap-1.5"
						>
							<Input
								value={renameDraft}
								onChange={(e) => setRenameDraft(e.target.value)}
								onBlur={commitRename}
								onKeyDown={(e) => {
									if (e.key === "Escape") setRenaming(false);
								}}
								autoFocus
								maxLength={120}
								aria-label="Rename conversation"
								className="h-7 w-[220px] text-ui"
								data-cloud-rename-input=""
							/>
						</form>
					) : (
						<h1 className="truncate text-ui font-semibold text-ink" data-cloud-conversation-title="">
							{title}
						</h1>
					)}

					<span
						className="inline-flex h-5 shrink-0 items-center gap-1 rounded-xs bg-soft px-1.5 text-meta font-medium text-muted"
						data-cloud-runtime-badge=""
					>
						<Cloud {...uiIcon(14)} />
						<span>Cloud</span>
					</span>

					{detail && detail.status !== "idle" && !isSealed && (
						<span className="shrink-0 text-meta text-muted" data-cloud-status-text={detail.status}>
							{cloudStatusLabel(detail.status, detail.lifecycleState)}
						</span>
					)}
				</div>

				<div className="flex shrink-0 items-center gap-1.5">
					{canContinue && detail && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => void ctrl.sendCommand(detail.id, { type: "continue" })}
							data-cloud-continue=""
						>
							<Play {...uiIcon(14)} />
							<span>Continue</span>
						</Button>
					)}

					{onQuickOpen && (
						<IconButton
							type="button"
							label="Quick search"
							onClick={onQuickOpen}
							{...tip(actionShortcut("quickOpen") ? `Search conversations… (${actionShortcut("quickOpen")})` : "Search conversations…")}
						>
							<Search {...uiIcon(14)} />
						</IconButton>
					)}

					{detail && (
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								render={
									<IconButton label="Cloud conversation actions" data-cloud-overflow="">
										<Ellipsis {...uiIcon(14)} />
									</IconButton>
								}
							/>
							<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[184px]">
								<DropdownMenuItem onClick={() => void ctrl.patchConversation(detail.id, { pinned: !detail.pinned })}>
									{detail.pinned ? "Unpin" : "Pin"}
								</DropdownMenuItem>
								{!isReadOnly && (
									<DropdownMenuItem
										onClick={() => {
											setRenameDraft(detail.name ?? "");
											setRenaming(true);
										}}
									>
										Rename
									</DropdownMenuItem>
								)}
								{!isReadOnly && (
									<DropdownMenuItem
										disabled={running || ctrl.compacting}
										onClick={() => void ctrl.sendCommand(detail.id, { type: "compact" })}
									>
										{ctrl.compacting ? "Compacting…" : "Compact context"}
									</DropdownMenuItem>
								)}
								{!isSealed && (
									<DropdownMenuItem disabled={ctrl.repairing} onClick={() => void ctrl.repairArchive(detail.id)}>
										{ctrl.repairing ? "Repairing archive…" : "Repair archive"}
									</DropdownMenuItem>
								)}
								<DropdownMenuItem
									disabled={ctrl.exporting}
									onClick={() => void ctrl.exportConversation(detail.id)}
									data-cloud-menu-export=""
								>
									<DropdownMenuIcon>
										<Download {...uiIcon(14)} />
									</DropdownMenuIcon>
									Export NDJSON
								</DropdownMenuItem>
								{canSeal && !isSealed && (
									<DropdownMenuItem disabled={ctrl.sealing} onClick={() => setConfirmSeal(true)} data-cloud-menu-seal="">
										<DropdownMenuIcon>
											<Lock {...uiIcon(14)} />
										</DropdownMenuIcon>
										Seal for export…
									</DropdownMenuItem>
								)}
								<DropdownMenuSeparator />
								{!isReadOnly && (
									<DropdownMenuItem onClick={() => void ctrl.patchConversation(detail.id, { archived: !detail.archived })}>
										{detail.archived ? "Unarchive" : "Archive"}
									</DropdownMenuItem>
								)}
								<DropdownMenuItem
									variant="destructive"
									disabled={deleteBlockedByExport}
									onClick={() => setConfirmDelete(true)}
									data-cloud-menu-delete=""
									data-cloud-delete-blocked={deleteBlockedByExport ? "true" : undefined}
								>
									Delete…
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			</header>

			{/* Optional read-only / desync / export status banners */}
			{(isSealed ||
				isSealPending ||
				isDrainMode ||
				isPausedExec ||
				!acceptsNew ||
				detail?.archiveState === "desynced" ||
				activeExportNotice) && (
				<div className="shrink-0 px-5 pt-3">
					<div className="mx-auto w-full max-w-chat space-y-2">
						{isSealed && (
							<div data-cloud-sealed-banner="">
								<Callout tone="neutral" title="Conversation sealed (read-only)">
									<p className="text-talk text-muted">
										{[
											detail?.sealedEntryCount != null ? `${detail.sealedEntryCount} entries` : null,
											detail?.sealedInboxCount ? `${detail.sealedInboxCount} queued` : null,
											detail?.sealedSha256 ? `sha256 ${detail.sealedSha256.slice(0, 12)}…` : null,
											hasVerifiedExport
												? "Export checksum verified (confirm backup saved when deleting)."
												: "Export and verify NDJSON checksum before deleting.",
										]
											.filter(Boolean)
											.join(" · ")}
									</p>
								</Callout>
							</div>
						)}
						{isSealPending && (
							<div data-cloud-seal-pending-banner="">
								<Callout tone="yellow" title="Sealing confirmation in progress (read-only)">
									<p className="text-talk text-muted">
										New messages, edits, and deletion are paused until sealing completes or reconciles.
									</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && isDrainMode && (
							<div data-cloud-drain-banner="">
								<Callout tone="yellow" title="Cloud Conversations in drain mode (read-only)">
									<p className="text-talk text-muted">
										New messages are paused while this server drains Cloud Conversations.
										{isPausedExec ? " Execution is paused." : ""}
									</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && !isDrainMode && isPausedExec && (
							<div data-cloud-paused-banner="">
								<Callout tone="yellow" title="Cloud execution paused">
									<p className="text-talk text-muted">Cloud execution is temporarily paused by the server administrator.</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && !isDrainMode && !isPausedExec && !acceptsNew && (
							<div data-cloud-frozen-banner="">
								<Callout tone="yellow" title="New cloud messages paused">
									<p className="text-talk text-muted">
										This server is not accepting new Cloud Conversations or messages right now.
									</p>
								</Callout>
							</div>
						)}
						{detail?.archiveState === "desynced" && !isSealed && (
							<div data-cloud-desync-banner="">
								<Callout tone="yellow" title="Archive mirror needs repair">
									<div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted">
										<span>
											Your live conversation is intact, but its Archive session mirror drifted. Run Archive Repair to start a clean replay.
										</span>
										<Button
											type="button"
											size="sm"
											variant="outline"
											disabled={ctrl.repairing}
											onClick={() => void ctrl.repairArchive(detail.id)}
											data-cloud-archive-repair=""
										>
											{ctrl.repairing ? <WorkingRing size={14} /> : <RefreshCw {...uiIcon(14)} />}
											<span>{ctrl.repairing ? "Repairing…" : "Repair archive"}</span>
										</Button>
									</div>
								</Callout>
							</div>
						)}
						{activeExportNotice && (
							<div data-cloud-export-notice="" data-cloud-export-verified={activeExportNotice.verified ? "true" : "false"}>
								<Callout
									tone={activeExportNotice.incomplete ? "yellow" : !activeExportNotice.verified ? "red" : "neutral"}
									title={
										activeExportNotice.incomplete
											? "Incomplete export (rescue mode)"
											: !activeExportNotice.verified
												? "Export verification failed"
												: "Exported & verified NDJSON"
									}
								>
									<div className="flex items-center justify-between gap-2 text-meta text-muted">
										<span>
											{activeExportNotice.incomplete
												? (activeExportNotice.verificationError ??
													"Server flagged X-Pika-Export-Incomplete. Sealed deletion remains blocked until a complete export is verified.")
												: !activeExportNotice.verified
													? (activeExportNotice.verificationError ??
														"Export checksum verification failed. Sealed deletion remains blocked.")
													: `Export checksum verified for ${activeExportNotice.count ?? 0} records${activeExportNotice.sha256 ? ` · sha256 ${activeExportNotice.sha256.slice(0, 12)}…` : ""}. Confirm the file saved locally before deleting.`}
										</span>
										<IconButton
											type="button"
											size="icon-xs"
											onClick={ctrl.clearExportNotice}
											label="Dismiss export notice"
											className="text-subtle hover:text-ink"
										>
											<X {...uiIcon(14)} />
										</IconButton>
									</div>
								</Callout>
							</div>
						)}
					</div>
				</div>
			)}

			{/* Transcript / empty draft canvas */}
			<div className="@container relative flex min-h-0 flex-1 flex-col">
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-10" data-cloud-transcript="">
				<LiveLinksEnabledContext.Provider value={true}>
				<LiveLinksContext.Provider value={links}>
				<div ref={contentRef} className="mx-auto flex w-full max-w-chat flex-col gap-4">
					{isDraft ? (
						<div className="flex flex-col items-center justify-center py-14 text-center" data-cloud-draft-empty="">
							<KubaiConversationHero size={48} className="mb-3" />
							<h2 className="text-heading font-semibold text-ink">
								{isReadOnly
									? isDrainMode
										? "Cloud Conversations are draining"
										: isPausedExec
											? "Cloud execution is paused"
											: "New cloud messages paused"
									: "Start a conversation"}
							</h2>
							{isReadOnly && (
								<p className="mt-1.5 max-w-[440px] text-talk text-muted">
									Select an existing conversation in the sidebar to inspect transcripts or export NDJSON.
								</p>
							)}
							{!isDrainMode && !ctrl.loadingModels && providers.length === 0 && (
								<div className="mt-4 flex flex-col items-center gap-2.5">
									{ctrl.modelsError && ctrl.modelsErrorCode !== "magpie_cloud_unconfigured" && (
										<p
											role="alert"
											data-cloud-models-error=""
											className="max-w-[460px] rounded-sm border border-yellow/30 bg-yellow-soft px-3 py-2 text-talk text-yellow"
										>
											Could not load cloud models: {ctrl.modelsError}
										</p>
									)}
									<div className="flex flex-wrap items-center justify-center gap-2">
										{ctrl.modelsError && (
											<Button type="button" variant="outline" onClick={() => void ctrl.refreshModels()} data-cloud-retry-models="">
												<RefreshCw {...uiIcon(14)} />
												<span>Retry loading models</span>
											</Button>
										)}
										{onOpenCloudSettings && (
											<Button type="button" variant="outline" onClick={onOpenCloudSettings} data-cloud-configure-magpie="">
												<Settings {...uiIcon(14)} />
												<span>Configure Magpie Gateway</span>
											</Button>
										)}
									</div>
								</div>
							)}
						</div>
					) : detailFailed ? (
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-center" role="alert" data-cloud-detail-error="">
							<p className="text-talk text-muted">{ctrl.actionError}</p>
							<Button type="button" size="sm" variant="outline" onClick={ctrl.retryLoadActive} data-cloud-retry-load="">
								<RefreshCw {...uiIcon(14)} />
								<span>Retry</span>
							</Button>
						</div>
					) : detailLoading ? (
						<div className="flex items-center justify-center gap-2 py-12 text-ui text-subtle" role="status" data-cloud-loading-detail="">
							<WorkingRing size={14} />
							<span>Loading conversation…</span>
						</div>
					) : (
						<>
							{ctrl.hasMoreBefore && (
								<div className="flex justify-center">
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={ctrl.loadingMore}
										onClick={() => void ctrl.loadEarlierMessages()}
										data-cloud-load-earlier=""
									>
										{ctrl.loadingMore ? "Loading earlier messages…" : "Load earlier messages"}
									</Button>
								</div>
							)}

							{ctrl.loadingDetail && ctrl.messages.length === 0 ? (
								<div className="flex items-center justify-center gap-2 py-12 text-ui text-subtle" role="status">
									<WorkingRing size={14} />
									<span>Loading conversation…</span>
								</div>
							) : ctrl.messages.length === 0 && !running && !isQueuedWithoutActiveRun ? (
								<p className="py-8 text-center text-talk text-subtle">No messages yet.</p>
							) : (
								ctrl.messages.map((entry) => <CloudTranscriptEntry key={entry.id} entry={entry} />)
							)}

							<LiveCloudStream streaming={ctrl.streaming} running={running} />

							{isQueuedWithoutActiveRun && !detail?.lastError && (
								<div
									role="status"
									data-cloud-queued-notice=""
									className="flex items-center justify-between gap-2 rounded-sm border border-line bg-soft px-3.5 py-2.5 text-meta text-muted"
								>
									<span>
										{detail?.pendingInboxCount && detail.pendingInboxCount > 1
											? `${detail.pendingInboxCount} queued messages waiting to resume.`
											: "Queued message waiting to resume."}
									</span>
								</div>
							)}

							{detail?.lastError && (
								<div
									role="alert"
									data-cloud-last-error=""
									className="rounded-sm border border-red/25 bg-red-soft px-3.5 py-2.5 text-meta text-red"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="flex items-center gap-1.5 font-medium">
											<AlertTriangle {...uiIcon(14)} />
											<span>Last run error: {detail.lastError}</span>
										</span>
										{canContinue && (
											<Button
												type="button"
												size="sm"
												variant="outline"
												onClick={() => void ctrl.sendCommand(detail.id, { type: "continue" })}
											>
												Continue
											</Button>
										)}
									</div>
								</div>
							)}
						</>
					)}
				</div>
				</LiveLinksContext.Provider>
				</LiveLinksEnabledContext.Provider>
			</div>
			<JumpToBottomChip visible={cloudLoaded && isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} beside />
			</div>

			{/* Bottom Composer dock (Graphite Flat Compact `.surface-composer`) */}
			{(!isReadOnly || Boolean(detail) || Boolean(ctrl.actionError || imageError)) && (
				<div className="shrink-0 px-5 pt-2 pb-4" data-cloud-composer-dock="">
				<div ref={composerWrapRef} className="@container mx-auto w-full max-w-chat space-y-2">
					{showStorageNotice && (
						<CloudStorageNotice
							ratio={storageRatio}
							full={storageFull}
							action={
								canContinueElsewhere ? (
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={continuing || ctrl.sending}
										onClick={() => void handleContinueElsewhere()}
										data-cloud-continue-elsewhere=""
									>
										{continuing && <WorkingRing size={14} />}
										<span>Continue in a new conversation</span>
									</Button>
								) : undefined
							}
						/>
					)}
					{(imageError || (ctrl.actionError && !(showStorageNotice && isCloudStorageFullCode(ctrl.actionErrorCode)))) && (
						<div className="space-y-1.5">
							<ComposerAlertBanner
								message={imageError ?? ctrl.actionError ?? ""}
								onDismiss={() => {
									updateBucket(activeComposerKey, (prev) => ({ ...prev, imageError: null }));
									ctrl.clearError();
								}}
								dataAttr={{ "data-cloud-error-banner": "" }}
							/>
							{showCloudMagpieCta && onOpenCloudSettings && (
								<div className="flex justify-end">
									<Button type="button" size="sm" variant="outline" onClick={onOpenCloudSettings} data-cloud-error-settings="">
										<Settings {...uiIcon(14)} />
										<span>Open Model Settings</span>
									</Button>
								</div>
							)}
						</div>
					)}

					{isReadOnly ? (
						detail ? (
							<div
								className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-soft px-4 py-3 text-ui text-muted"
								data-cloud-readonly-composer=""
							>
								<div className="flex items-center gap-2">
									{!isSealed && canSeal && (
										<Button
											type="button"
											size="sm"
											variant="outline"
											disabled={ctrl.sealing}
											onClick={() => setConfirmSeal(true)}
											data-cloud-readonly-seal=""
										>
											<Lock {...uiIcon(14)} />
											<span>{ctrl.sealing ? "Sealing…" : "Seal"}</span>
										</Button>
									)}
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={ctrl.exporting}
										onClick={() => void ctrl.exportConversation(detail.id)}
										data-cloud-export=""
									>
										<Download {...uiIcon(14)} />
										<span>{ctrl.exporting ? "Exporting…" : "Export NDJSON"}</span>
									</Button>
									{requiresVerifiedExport && (
										<Button
											type="button"
											size="sm"
											variant="destructive"
											disabled={deleteBlockedByExport}
											onClick={() => setConfirmDelete(true)}
											data-cloud-readonly-delete=""
											{...tip(
												deleteBlockedByExport
													? isSealed
														? "Export and verify NDJSON checksum before deleting"
														: "Seal, export, and verify NDJSON before deleting in drain mode"
													: "Delete verified sealed conversation",
											)}
										>
											<span>Delete</span>
										</Button>
									)}
								</div>
							</div>
						) : null
					) : (
						<>
							<ComposerFrame
								dragActive={dragActive}
								compact
								header={
									usageStrip.open ? (
										<ContextTelemetryTrigger
											variant="strip"
											className="@max-[480px]:hidden"
											telemetry={cloudTelemetry}
											contextUsage={detail?.contextUsage}
											running={running}
											disabled={ctrl.sending || detailLoading || detailFailed}
											activePopover={usagePopover}
											onActivePopoverChange={setUsagePopover}
											suppressHover={modelPickerOpen}
											onToggleUsage={usageStrip.toggle}
											contentInset={10}
										/>
									) : undefined
								}
								frameProps={{
									...({ "data-cloud-composer": "" } as Record<string, string>),
									onDragOver: (event: DragEvent<HTMLDivElement>) => {
										if (!imagesEnabled) return;
										event.preventDefault();
										setDragActive(true);
									},
									onDragLeave: () => setDragActive(false),
									onDrop: handleDrop,
								}}
								topStrip={
									<>
										{images.length > 0 && (
											<div className="flex flex-wrap items-center gap-2" data-cloud-image-strip="">
												{images.map((img, idx) => (
													<div
														key={`${img.name}-${idx}`}
														data-cloud-image-chip={idx}
														className="inline-flex items-center gap-2 rounded-sm border border-line bg-soft py-1 pr-1.5 pl-1.5 text-meta"
													>
														<img
															src={`data:${img.mimeType};base64,${img.data}`}
															alt={img.name}
															className="size-7 rounded-xs object-cover"
														/>
														<div className="min-w-0 max-w-[140px]">
															<div className="truncate font-medium text-ink">{img.name}</div>
															<div className="text-meta text-subtle tnum">
																{formatCloudKiB(img.encodedBase64Bytes)}
																{img.downscaled ? " · resized" : ""}
															</div>
														</div>
														<UnkeptPicture image={img} />
														<Pressable
															type="button"
															aria-label={`Remove ${img.name}`}
															onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
															className="size-5 justify-center rounded-xs text-subtle hover:text-ink"
														>
															<X {...uiIcon(14)} />
														</Pressable>
													</div>
												))}
												<span
													data-cloud-wire-budget=""
													className={cn("ml-auto font-mono text-meta tnum", wireBudget.exceeds ? "font-medium text-red" : "text-subtle")}
												>
													{formatCloudKiB(wireBudget.wireBytes)} / {formatCloudKiB(wireBudget.limitBytes)}
													{wireBudget.queued ? " queued" : ""}
												</span>
											</div>
										)}
										{wireBudget.warning && (
											<div
												role={wireBudget.severity === "error" ? "alert" : "status"}
												data-cloud-budget-warning=""
												data-cloud-budget-severity={wireBudget.severity}
												className={cn(
													"flex w-full items-start gap-1.5 rounded-sm px-2 py-1.5 text-meta",
													wireBudget.severity === "error" ? "bg-red-soft text-red" : "bg-yellow-soft text-yellow",
												)}
											>
												<AlertTriangle {...uiIcon(14)} className="mt-0.5 shrink-0" />
												<span>{wireBudget.warning}</span>
											</div>
										)}
									</>
								}
								controlsLeft={
									<>
										{imagesEnabled && (
											<>
												<FileInput
													ref={fileInputRef}
													accept="image/png,image/jpeg,image/webp"
													multiple
													onChange={handleFileChange}
													className="hidden"
													data-cloud-image-input=""
												/>
												<Button
													type="button"
													size="icon-sm"
													variant="ghost"
													disabled={processingImages || images.length >= CLOUD_MAX_IMAGES}
													onClick={() => fileInputRef.current?.click()}
													aria-label="Attach image"
													data-cloud-attach-image=""
													{...tip(
														images.length >= CLOUD_MAX_IMAGES
															? `Max ${CLOUD_MAX_IMAGES} images per message`
															: "Attach image (resized client-side to ≤512 KiB)",
													)}
												>
													<ImagePlus {...uiIcon(14)} />
												</Button>
											</>
										)}

										{/* Model Picker */}
										<div
											ref={setModelTriggerEl}
											onMouseEnter={() => {
												modelHover.cancelClose();
												if (!isReadOnly && !modelPickerOpen) {
													modelHover.scheduleOpen(HUD_HOVER_OPEN_DELAY_MS, () => openModelPicker(true));
												}
											}}
											onMouseLeave={(e: ReactMouseEvent<HTMLDivElement>) => {
												modelHover.cancelOpen();
												if (!modelPickerOpen) return;
												const movingUp = e.clientY <= e.currentTarget.getBoundingClientRect().top + 4;
												scheduleModelClose(movingUp ? HUD_UPWARD_TRAVEL_GRACE_MS : HUD_SIDE_LEAVE_CLOSE_DELAY_MS);
											}}
											className="relative inline-flex min-w-0 max-w-[min(150px,100%)] shrink items-center @max-[630px]:max-w-[min(104px,100%)]"
										>
											<Pressable
												type="button"
												onClick={handleModelTriggerClick}
												aria-haspopup="dialog"
												aria-expanded={modelPickerOpen}
												aria-label={activeCleanModel.title ? `Model: ${activeCleanModel.title}` : "Select cloud model"}
												data-cloud-model-trigger=""
												className={cn(
													"h-7 min-w-0 max-w-[min(150px,100%)] shrink gap-1.5 px-2 text-ui font-medium text-ink hover:bg-hover @max-[630px]:max-w-[min(104px,100%)] @max-[630px]:px-1.5",
													modelPickerOpen && "bg-hover",
												)}
											>
												<MakerLogo maker={activeMaker} size={14} />
												<span className="min-w-0 truncate">{activeCleanModel.title}</span>
												<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
											</Pressable>
											<ModelPickerPopover
												providers={providers}
												{...(activeProvider ? { provider: activeProvider } : {})}
												{...(activeModelId ? { modelId: activeModelId } : {})}
												thinking={activeThinking}
												{...(supportsServiceTier ? { serviceTier: activeServiceTier, onChangeServiceTier: handleServiceTierChange } : {})}
												open={modelPickerOpen}
												onOpenChange={(next) => (next ? openModelPicker(false) : closeModelPicker())}
												renderTrigger={false}
												anchor={modelTriggerEl}
												openedByHover={modelOpenedByHover}
												onPopoverMouseEnter={() => modelHover.cancelClose()}
												onPopoverMouseLeave={() => scheduleModelClose(HUD_POPOVER_LEAVE_CLOSE_DELAY_MS)}
												{...(cloudQuota ? { magpieQuota: cloudQuota } : {})}
												{...(ctrl.modelsError ? { modelsError: ctrl.modelsError, onRetryModels: () => void ctrl.refreshModels() } : {})}
												side="top"
												align="start"
												onSelect={handleSelectModel}
												canManageProviders={Boolean(onOpenCloudSettings)}
												{...(onOpenCloudSettings ? { onConnectProvider: () => onOpenCloudSettings() } : {})}
											/>
										</div>

										{/* Thinking level (off | minimal | low | medium | high | xhigh | max) */}
										<ThinkingEffortPicker
											value={activeThinking}
											onChange={handleThinkingChange}
											includeMax
											className={cn(
												"min-w-0 max-w-full shrink-0",
												"@max-[630px]:px-1 @max-[630px]:[&>span.truncate]:hidden",
												running && "[&>span.truncate]:hidden",
											)}
										/>

										{/* Service tier: compact inline menu matching the Agent composer (hidden for APIs without tiers). */}
										{supportsServiceTier && (
											<DropdownMenu modal={false}>
												<DropdownMenuTrigger
													render={
														<Button
															type="button"
															size="sm"
															variant="ghost"
															aria-label={`Service tier: ${TIER_META[activeServiceTier].name}`}
															data-cloud-service-tier=""
															data-tier-value={activeServiceTier}
															className={cn(
																"min-w-0 max-w-full shrink-0 gap-1.5 data-popup-open:bg-hover data-popup-open:text-ink @max-[630px]:px-1.5 @max-[630px]:[&>span]:hidden @max-[420px]:hidden",
																activeServiceTier === "standard" ? "text-muted" : "font-medium text-ink",
															)}
														/>
													}
												>
													<ServiceTierIcon tier={activeServiceTier} size={14} />
													<span>{TIER_META[activeServiceTier].name}</span>
													<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
												</DropdownMenuTrigger>
												<DropdownMenuContent
													side="top"
													align="start"
													sideOffset={6}
													className="min-w-[180px]"
													data-cloud-service-tier-menu=""
												>
													<DropdownMenuGroup>
														<DropdownMenuLabel>Service tier</DropdownMenuLabel>
														{SERVICE_TIERS.map((tier) => {
															const active = tier === activeServiceTier;
															return (
																<DropdownMenuItem
																	key={tier}
																	role="menuitemradio"
																	aria-checked={active}
																	onClick={() => handleServiceTierChange(tier)}
																	data-cloud-tier-option={tier}
																	data-selected={active ? "true" : undefined}
																>
																	<DropdownMenuIcon>{active ? <Check {...uiIcon(14)} className="shrink-0" /> : null}</DropdownMenuIcon>
																	<ServiceTierIcon tier={tier} size={14} />
																	<span className={cn("shrink-0", active && "font-medium")}>{TIER_META[tier].name}</span>
																	{TIER_META[tier].tag && (
																		<DropdownMenuHint className="ml-auto">{TIER_META[tier].tag}</DropdownMenuHint>
																	)}
																</DropdownMenuItem>
															);
														})}
													</DropdownMenuGroup>
												</DropdownMenuContent>
											</DropdownMenu>
										)}

										{/* Ultra-compact Tools popover: only the three tool switches. */}
										<Popover modal={false}>
											<PopoverTrigger
												render={
													<Button
														type="button"
														size="sm"
														variant="ghost"
														aria-label={activeToolsCount > 0 ? `Tools (${activeToolsCount} active)` : "Tools"}
														data-cloud-tools-trigger=""
														className={cn(
															"min-w-0 max-w-full shrink-0 gap-1.5 data-popup-open:bg-hover data-popup-open:text-ink @max-[630px]:px-1.5 @max-[420px]:[&>svg:last-child]:hidden",
															activeToolsCount > 0 ? "font-medium text-ink" : "text-muted",
														)}
													/>
												}
											>
												<Wrench {...uiIcon(14)} className="shrink-0" />
												<span className="truncate @max-[630px]:hidden">Tools</span>
												{activeToolsCount > 0 && (
													<span
														data-cloud-tools-count=""
														className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent px-1 text-meta leading-none font-semibold text-on-accent tnum"
													>
														{activeToolsCount}
													</span>
												)}
												<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
											</PopoverTrigger>
											<PopoverContent
												side="top"
												align="start"
												sideOffset={6}
												className="surface-popover w-[250px] max-w-[calc(100vw-24px)] p-1"
												data-cloud-tools-popover=""
											>
												<div className="px-2 pt-1 pb-1 text-meta font-medium text-subtle">Tools</div>
												<div className="space-y-0.5" role="group" aria-label="Cloud tools" data-cloud-tools="">
													{CLOUD_TOOL_ITEMS.map((item) => {
														const capabilityMissing = Boolean(item.capability && !capabilities.has(item.capability));
														const lockedOut =
															(item.key === "memory" && dataAccessMode === "external_tools") ||
															((item.key === "web" || item.key === "mcp") && dataAccessMode === "private_memory");
														const enabled = !lockedOut && !capabilityMissing && Boolean(activeTools[item.key]);
														const hint = lockedOut
															? item.key === "memory"
																? "Disabled: conversation uses External Tools"
																: "Disabled: conversation uses Private Memory"
															: capabilityMissing
																? `${item.label} is not advertised by this server`
																: item.description;
														return (
															<div
																key={item.key}
																data-cloud-tool-row={item.key}
																data-tip={hint}
																className="flex items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-menu-hi"
															>
																<span className={cn("shrink-0", lockedOut ? "text-subtle" : "text-muted")}>
																	{lockedOut ? <Lock {...uiIcon(14)} /> : <item.Icon {...uiIcon(14)} />}
																</span>
																<span className={cn("min-w-0 flex-1 truncate text-ui", lockedOut ? "text-muted" : "text-ink")}>
																	{item.label}
																</span>
																{capabilityMissing && <span className="shrink-0 text-meta text-subtle">Unavailable</span>}
																<Switch
																	checked={enabled}
																	disabled={capabilityMissing || lockedOut || detailLoading}
																	onCheckedChange={() => handleToggleTool(item.key)}
																	aria-label={item.label}
																	data-cloud-tool={item.key}
																	data-active={enabled ? "true" : undefined}
																	data-locked={lockedOut ? "true" : undefined}
																/>
															</div>
														);
													})}
												</div>
											</PopoverContent>
										</Popover>
									</>
								}
								controlsRight={
									<>
										{!running && (
											<span
												data-cloud-language-picker=""
												className="inline-flex min-w-0 shrink-0 [&_[data-language-picker]>span]:hidden"
											>
												<ComposerLanguagePicker
													{...(activeLanguage ? { language: activeLanguage } : {})}
													compact
													onSelect={handleLanguageChange}
												/>
											</span>
										)}

										{running && detail && (
											<>
												<DropdownMenu modal={false}>
													<DropdownMenuTrigger
														render={
															<Button
																type="button"
																size="sm"
																variant="ghost"
																aria-label={`Delivery mode: ${delivery === "steer" ? "Steer" : "Follow up"}`}
																data-cloud-delivery-trigger=""
																className="gap-1"
															/>
														}
													>
														<span>{delivery === "steer" ? "Steer" : "Follow up"}</span>
														<ChevronDown {...uiIcon(14)} />
													</DropdownMenuTrigger>
													<DropdownMenuContent side="top" align="end" sideOffset={6} className="min-w-[152px]">
														<DropdownMenuItem
															onClick={() => {
																retryDeliveryRef.current = null;
																updateBucket(activeComposerKey, (prev) => ({ ...prev, delivery: "steer" }));
															}}
														>
															Steer current turn
														</DropdownMenuItem>
														<DropdownMenuItem
															onClick={() => {
																retryDeliveryRef.current = null;
																updateBucket(activeComposerKey, (prev) => ({ ...prev, delivery: "follow_up" }));
															}}
														>
															Queue follow-up
														</DropdownMenuItem>
													</DropdownMenuContent>
												</DropdownMenu>

												<ComposerSubmitButton
													label="Abort run"
													stopping
													onClick={() => void ctrl.sendCommand(detail.id, { type: "abort" })}
													data-cloud-abort=""
													className="shrink-0"
												>
													<Square {...uiIcon(14)} fill="currentColor" className="shrink-0" />
												</ComposerSubmitButton>
											</>
										)}

										{usageStrip.open && (
											<ContextTelemetryTrigger
												variant="ring"
												className="@[480px]:hidden"
												telemetry={cloudTelemetry}
												contextUsage={detail?.contextUsage}
														running={running}
												disabled={ctrl.sending || detailLoading || detailFailed}
												activePopover={usagePopover}
												onActivePopoverChange={setUsagePopover}
												suppressHover={modelPickerOpen}
											/>
										)}

										{!usageStrip.open && (
											<>
												<ContextTelemetryTrigger
													variant="ring"
													className="@max-[480px]:hidden"
													telemetry={cloudTelemetry}
													contextUsage={detail?.contextUsage}
																	running={running}
													disabled={ctrl.sending || detailLoading || detailFailed}
													activePopover={usagePopover}
													onActivePopoverChange={setUsagePopover}
													suppressHover={modelPickerOpen}
													onToggleUsage={usageStrip.toggle}
												/>
												<LiveCompactContextUsageMeter
													className="@[480px]:hidden"
													fallbackUsage={detail?.contextUsage}
													disabled={ctrl.sending || detailLoading || detailFailed}
												/>
											</>
										)}

										<ComposerSubmitButton
											label="Send cloud message"
											disabled={!canSubmit}
											onClick={() => void handleSubmit()}
											data-cloud-send=""
											className="shrink-0"
										>
											<ArrowUp {...uiIcon(14)} className="shrink-0" />
										</ComposerSubmitButton>
									</>
								}
								after={
									isDraft && logicalProjects && logicalProjects.length > 0 ? (
										<div className="mt-2 flex min-w-0 items-center gap-1 px-0.5 text-meta text-muted" data-cloud-project-rail="">
											<ProjectContextSelector
												projects={logicalProjects}
												allowAllWhenUnlinked
												value={draftProjectId}
												onChange={setDraftProjectId}
												{...(onOpenProjectManager ? { onOpenProjectManager } : {})}
												disabled={isReadOnly}
												compact
												variant="quiet"
												ariaLabel="Conversation project scope"
												className="min-w-0"
											/>
										</div>
									) : undefined
								}
							>
								<Textarea
									ref={textareaRef}
									rows={2}
									value={draft}
									onChange={(event) => {
										if (retryDeliveryRef.current?.conversationId === detail?.id) {
											retryDeliveryRef.current = null;
										}
										setText(event.target.value);
									}}
									onCompositionStart={() => {
										composingRef.current = true;
									}}
									onCompositionEnd={() => {
										composingRef.current = false;
										writeDraft();
										followStored();
									}}
									onBlur={followStored}
									onKeyDown={handleKeyDown}
									onPaste={handlePaste}
									disabled={ctrl.sending || detailLoading || detailFailed}
									placeholder={running ? "Send a message…" : "Ask anything in the cloud…"}
									aria-label="Cloud conversation message"
									data-cloud-composer-input=""
									className="max-h-[192px] min-h-11 resize-none border-0 bg-transparent px-0 py-0 text-read shadow-none focus:border-transparent focus:shadow-none disabled:bg-transparent"
								/>
							</ComposerFrame>
						</>
					)}
				</div>
				</div>
			)}

			{confirmDelete && detail && (
				<CloudDeleteConfirmDialog
					conversation={detail}
					drainMode={isDrainMode}
					verifiedReceipt={verifiedReceipt}
					hasVerifiedExport={hasVerifiedExport}
					onConfirm={() => {
						setConfirmDelete(false);
						void ctrl.deleteConversation(detail);
					}}
					onCancel={() => setConfirmDelete(false)}
				/>
			)}

			{confirmSeal && detail && (
				<ConfirmDialog
					title={`Seal “${cloudConversationTitle(detail)}”?`}
					confirmLabel="Seal irreversibly"
					onConfirm={() => {
						setConfirmSeal(false);
						void ctrl.sealConversation(detail.id);
					}}
					onCancel={() => setConfirmSeal(false)}
				>
					<p className="text-talk text-muted">
						Sealing makes this conversation permanently read-only so you can export a checksummed NDJSON archive (including any queued
						messages). This cannot be undone.
					</p>
				</ConfirmDialog>
			)}

			{confirmExternalTool && detail && detail.id === confirmExternalTool.conversationId && (
				<ConfirmDialog
					title={`Enable ${confirmExternalTool.tool === "web" ? "Web" : "MCP"} and lock to External Tools?`}
					confirmLabel={`Enable ${confirmExternalTool.tool === "web" ? "Web" : "MCP"}`}
					onConfirm={() => {
						const target = confirmExternalTool;
						setConfirmExternalTool(null);
						if (!detail || detail.id !== target.conversationId || isReadOnly) return;
						void ctrl.patchConversation(detail.id, {
							tools: { ...activeTools, [target.tool]: true, memory: false },
						});
					}}
					onCancel={() => setConfirmExternalTool(null)}
				>
					<p className="text-talk text-muted" data-cloud-confirm-external-tools="">
						Enabling {confirmExternalTool.tool === "web" ? "Web" : "MCP"} immediately and irreversibly locks this conversation to{" "}
						<strong className="font-medium text-ink">External Tools</strong> and permanently disables Private Memory, even if you turn it
						off later.
					</p>
				</ConfirmDialog>
			)}
		</section>
	);
}
