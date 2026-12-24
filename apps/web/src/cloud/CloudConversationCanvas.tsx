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
import { UI_ICON_STROKE } from "../components/icons";
import { KubaiConversationHero } from "../components/KubaiIcons";
import { Markdown } from "../components/Markdown";
import { StreamingMarkdown } from "../components/StreamingMarkdown";
import { Callout, ConfirmDialog, cx, Pill } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui-shadcn/dropdown-menu";
import { Input } from "../components/ui-shadcn/input";
import {
	type CloudConversationDetail,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudDeliveryMode,
	type CloudMessageEntry,
	cloudApiSupportsServiceTier,
	DEFAULT_CLOUD_TOOLS,
	normalizeCloudMessageEntry,
	sanitizeCloudModelMetaHints,
} from "../lib/cloud";
import { classifyImageContent } from "../lib/safe-image";
import type { CloudCapability } from "../lib/types";
import { BAR_BUTTON } from "../nodes/chrome/Chrome";
import { tip } from "../nodes/chrome/Tooltips";
import type { MagpieQuotaReport } from "../nodes/contract";
import { actionShortcut } from "../nodes/keys";
import {
	ComposerAlertBanner,
	HUD_CLICK_AFTER_HOVER_GUARD_MS,
	HUD_HOVER_OPEN_DELAY_MS,
	HUD_POPOVER_LEAVE_CLOSE_DELAY_MS,
	HUD_SIDE_LEAVE_CLOSE_DELAY_MS,
	HUD_UPWARD_TRAVEL_GRACE_MS,
} from "../nodes/workspace/ComposerDock";
import { ComposerLanguagePicker } from "../nodes/workspace/ComposerLanguagePicker";
import { inferMaker, MakerLogo, ServiceTierIcon } from "../nodes/workspace/hud/modelIcons";
import { SERVICE_TIERS, TIER_META } from "../nodes/workspace/hud/types";
import { cleanModelLabel, ModelPickerPopover } from "../nodes/workspace/ModelPickerPopover";
import { findModelMetadata, type HarnessModelProvider, isThinkingLevel, loadModelPreferences } from "../nodes/workspace/modelPreferences";
import { WorkingRing } from "../nodes/workspace/status";
import { ThinkingEffortPicker } from "../nodes/workspace/ThinkingEffortPicker";
import { useDraftLanguage, useHoverTimers } from "../nodes/workspace/threadCanvasHooks";
import { CloudDeleteConfirmDialog } from "./CloudDeleteConfirmDialog";
import { CloudStatusDot, cloudStatusLabel } from "./CloudStatusDot";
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

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

const CLOUD_DRAFT_COMPOSER_KEY = "__draft__";

interface CloudComposerBucket {
	text: string;
	images: DownscaledCloudImage[];
	imageError: string | null;
	delivery: CloudDeliveryMode;
}

const EMPTY_COMPOSER_BUCKET: CloudComposerBucket = {
	text: "",
	images: [],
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
		description: "Recall and save durable facts (locks conversation to Private Memory on first use; disabled when Web or MCP is enabled)",
		capability: "memory",
		Icon: Bookmark,
	},
	{
		key: "web",
		label: "Web",
		description: "Search web pages via Magpie (immediately locks conversation to External Tools and disables Private Memory)",
		capability: "web",
		Icon: Globe,
	},
	{
		key: "mcp",
		label: "MCP",
		description:
			"Use owner-allowlisted remote Cloud MCP servers (immediately locks conversation to External Tools and disables Private Memory)",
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
		<div className="mb-2 rounded-[6px] border border-line bg-soft/60 text-[12px]" data-cloud-thinking="">
			<button
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				className="flex h-7 w-full items-center gap-1.5 px-2.5 text-left text-[12px] font-medium text-muted transition-colors duration-[120ms] hover:text-ink"
			>
				{open ? <ChevronDown size={12} {...ICON} /> : <ChevronRight size={12} {...ICON} />}
				<span>{live ? "Thinking…" : "Thought process"}</span>
			</button>
			{open && <div className="border-t border-line px-3 py-2 text-[12px] leading-[1.5] whitespace-pre-wrap text-muted">{text}</div>}
		</div>
	);
}

function CloudTranscriptEntry({ entry }: { entry: CloudMessageEntry }) {
	const role = extractMessageRole(entry);
	if (role === "compaction") {
		return (
			<div className="my-3 flex items-center gap-3 text-[12px] text-subtle" data-cloud-entry-compaction={entry.id}>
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
		const images = blocks.filter((b) => b.kind === "image");
		return (
			<div className="flex justify-end" data-cloud-message-role="user" data-cloud-entry-id={entry.id}>
				<div className="max-w-[82%] rounded-[12px] border border-line bg-soft px-3.5 py-2.5 text-[15px] leading-[1.55] text-ink">
					{images.length > 0 && (
						<div className="mb-2 flex flex-wrap gap-2">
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
										className="max-h-[180px] max-w-[240px] rounded-[6px] border border-line object-contain"
									/>
								);
							})}
						</div>
					)}
					{texts.length > 0 && <div className="whitespace-pre-wrap break-words">{texts.join("\n")}</div>}
				</div>
			</div>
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
				className={cx(
					"rounded-[6px] border px-3 py-2 text-[12px]",
					isError ? "border-red/25 bg-red-soft text-red" : "border-line bg-soft/50 text-muted",
				)}
				data-cloud-message-role="toolResult"
				data-cloud-entry-id={entry.id}
			>
				<div className="flex items-center gap-1.5 font-medium text-ink">
					<Wrench size={12} {...ICON} className="text-subtle" />
					<span>{toolName}</span>
					{isError && <Pill tone="red">Error</Pill>}
				</div>
				{summary && (
					<pre className="mt-1 max-h-[140px] overflow-auto font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-words text-muted">
						{summary}
					</pre>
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
			<div
				className="min-w-0 space-y-2 text-[15px] leading-[1.6] text-ink"
				data-cloud-message-role="assistant"
				data-cloud-entry-id={entry.id}
			>
				{thinking && <ThinkingDisclosure text={thinking} />}
				{toolCalls.length > 0 && (
					<div className="flex flex-wrap gap-1.5">
						{toolCalls.map((call, idx) => (
							<span
								key={idx}
								className="inline-flex items-center gap-1.5 rounded-[4px] border border-line bg-soft px-2 py-0.5 font-mono text-[11px] text-muted"
							>
								<Wrench size={11} {...ICON} />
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
					<div role="alert" className="rounded-[6px] border border-red/25 bg-red-soft px-3 py-2 text-[12px] text-red">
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
		<div className="min-w-0 space-y-2 text-[15px] leading-[1.6] text-ink" data-cloud-streaming="">
			{streaming.thinking && <ThinkingDisclosure text={streaming.thinking} live />}
			{streaming.activeTools.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5" data-cloud-active-tools="">
					{streaming.activeTools.map((tool) => (
						<span
							key={tool.id}
							data-cloud-active-tool={tool.id}
							data-cloud-tool-status={tool.status}
							aria-label={`${tool.name}: ${tool.status === "error" ? "failed" : tool.status === "done" ? "succeeded" : "running"}`}
							className={cx(
								"inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 font-mono text-[11px]",
								tool.status === "error"
									? "border-red/25 bg-red-soft text-red"
									: tool.status === "done"
										? "border-line bg-soft text-muted"
										: "border-line-strong bg-raised text-ink",
							)}
						>
							{tool.status === "running" ? (
								<WorkingRing size={10} />
							) : tool.status === "error" ? (
								<AlertTriangle size={11} {...ICON} />
							) : (
								<Check size={11} {...ICON} />
							)}
							<span>{tool.name}</span>
							{tool.status === "error" && <span className="font-sans text-[11px] font-medium">failed</span>}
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
					<div className="flex items-center gap-2 text-[12px] text-subtle" role="status">
						<WorkingRing size={11} />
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
	onOpenCloudSettings?: () => void;
	onQuickOpen?: () => void;
	/** Optional image downscaler override (for deterministic tests). */
	downscaleImage?: typeof downscaleCloudImage;
}

export function CloudConversationCanvas({
	ctrl,
	onOpenCloudSettings,
	onQuickOpen,
	downscaleImage = downscaleCloudImage,
}: CloudConversationCanvasProps) {
	const isDraft = ctrl.draftMode || !ctrl.selectedId;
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

	// Astra P1-10 + Opus P2-3: per-conversation isolated composer buckets + monotonic generation guards
	// so switching conversations never leaks draft text, async downscaled images, or failed-send recovery.
	const [composerByKey, setComposerByKey] = useState<Record<string, CloudComposerBucket>>({});
	const [processingByKey, setProcessingByKey] = useState<Record<string, number>>({});
	const [dragActive, setDragActive] = useState(false);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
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
	// Separate generation counters per conversation key:
	// - `attachmentGenByKeyRef` invalidates in-flight async image downscaling on switch-away or submit (NOT while typing text in the same conversation).
	// - `draftEditGenByKeyRef` invalidates stale failed-send recovery if the user edits text/images or submits again in that conversation.
	const attachmentGenByKeyRef = useRef<Record<string, number>>({});
	const draftEditGenByKeyRef = useRef<Record<string, number>>({});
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
	const bumpDraftEditGen = (key: string): number => {
		const next = ++nextGenRef.current;
		draftEditGenByKeyRef.current[key] = next;
		return next;
	};

	const activeBucket = composerByKey[activeComposerKey] ?? EMPTY_COMPOSER_BUCKET;
	const draft = activeBucket.text;
	const images = activeBucket.images;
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
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);

	const openModelPicker = useCallback(
		(byHover: boolean) => {
			modelHover.cancelClose();
			modelHover.cancelOpen();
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

	const hasConfiguredCloudMagpie = useMemo(
		() => providers.some((p) => p.providerId === "magpie" && p.configured),
		[providers],
	);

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
			setRenaming(false);
			setConfirmDelete(false);
			setConfirmSeal(false);
			setConfirmExternalTool(null);
		}
	}, [activeComposerKey, closeModelPicker]);

	// Keep transcript scrolled near bottom as new messages/stream arrive.
	const transcriptScrollSignal = `${ctrl.messages.length}:${ctrl.streaming.text.length}:${ctrl.streaming.thinking.length}`;
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (distanceFromBottom < 180) {
			el.scrollTop = el.scrollHeight;
		}
	}, [transcriptScrollSignal]);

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
		const remaining = CLOUD_MAX_IMAGES - (composerByKey[targetKey]?.images.length ?? 0);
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
			bumpDraftEditGen(targetKey);
			updateBucket(targetKey, (prev) => ({
				...prev,
				images: [...prev.images, ...nextBatch].slice(0, CLOUD_MAX_IMAGES),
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

	const canSubmit =
		!isReadOnly &&
		!detailLoading &&
		!detailFailed &&
		!ctrl.sending &&
		!processingImages &&
		!wireBudget.exceeds &&
		(draft.trim().length > 0 || images.length > 0);

	const handleSubmit = async () => {
		if (!canSubmit) return;
		const targetKey = activeComposerKeyRef.current;
		bumpAttachmentGen(targetKey);
		const submitGen = bumpDraftEditGen(targetKey);
		const text = draft.trim();
		const submittedImages = [...images];
		const attached = submittedImages.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
		const submitDelivery: CloudDeliveryMode =
			!isDraft && detail && retryDeliveryRef.current?.conversationId === detail.id
				? retryDeliveryRef.current.delivery
				: running
					? delivery
					: "prompt";
		updateBucket(targetKey, (prev) => ({
			...prev,
			text: "",
			images: [],
			imageError: null,
		}));
		try {
			if (isDraft) {
				const hints = resolveDiscoveredModelHints(draftModel.provider, draftModel.modelId);
				await ctrl.createAndSend({
					message: text,
					...(attached.length > 0 ? { images: attached } : {}),
					...(draftModel.provider ? { provider: draftModel.provider } : {}),
					...(draftModel.modelId ? { model: draftModel.modelId } : {}),
					...hints,
					...(draftModel.thinking ? { thinking: draftModel.thinking } : {}),
					...(supportsServiceTier && draftModel.serviceTier ? { serviceTier: draftModel.serviceTier } : {}),
					...(draftLanguage ? { language: draftLanguage } : {}),
					tools: draftTools,
				});
			} else if (detail && detail.id === ctrl.selectedId) {
				await ctrl.sendMessage({
					message: text,
					...(attached.length > 0 ? { images: attached } : {}),
					delivery: submitDelivery,
				});
				if (retryDeliveryRef.current?.conversationId === detail.id) {
					retryDeliveryRef.current = null;
				}
			}
		} catch (cause) {
			if (!isDraft && detail && activeComposerKeyRef.current === detail.id) {
				retryDeliveryRef.current = { conversationId: detail.id, delivery: submitDelivery };
			}
			// Handle smooth transition from `"__draft__"` -> newly created `convId` when first message failed definitively,
			// while strictly isolating recovery by `(targetKey, submitGen)` so switching A -> B NEVER restores into B!
			const transitionedId =
				isDraft && cause && typeof cause === "object" && "cloudTransitionedConversationId" in cause
					? (cause as { cloudTransitionedConversationId?: string }).cloudTransitionedConversationId
					: undefined;
			const restoreKey = transitionedId ?? targetKey;
			const generationMatches =
				transitionedId !== undefined
					? draftEditGenByKeyRef.current[transitionedId] === undefined
					: draftEditGenByKeyRef.current[targetKey] === submitGen;
			if (generationMatches) {
				updateBucket(restoreKey, (prev) => ({
					...prev,
					text: prev.text ? prev.text : text,
					images: prev.images.length > 0 ? prev.images : submittedImages,
				}));
			}
		}
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink"
			aria-label="Cloud Conversation"
			data-cloud-conversation-canvas=""
			data-cloud-conversation-id={detail?.id ?? "draft"}
		>
			{/* Calm top header bar */}
			<header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-5">
				<div className="flex min-w-0 items-center gap-2">
					{detail ? (
						<CloudStatusDot status={detail.status} lifecycleState={detail.lifecycleState} size={11} />
					) : (
						<Cloud size={14} {...ICON} className="shrink-0 text-muted" />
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
								className="h-7 w-[220px] text-[13px]"
								data-cloud-rename-input=""
							/>
						</form>
					) : (
						<h1 className="truncate text-[14px] font-semibold text-ink" data-cloud-conversation-title="">
							{title}
						</h1>
					)}

					<span
						className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[4px] bg-soft px-1.5 text-[11px] font-medium text-muted"
						data-cloud-runtime-badge=""
					>
						<Cloud size={11} {...ICON} />
						<span>Cloud</span>
					</span>

					{detail && detail.status !== "idle" && !isSealed && (
						<span className="shrink-0 text-[12px] text-muted" data-cloud-status-text={detail.status}>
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
							<Play size={12} {...ICON} />
							<span>Continue</span>
						</Button>
					)}

					{onQuickOpen && (
						<button
							type="button"
							className={BAR_BUTTON}
							aria-label="Quick search"
							onClick={onQuickOpen}
							{...tip(actionShortcut("quickOpen") ? `Search conversations… (${actionShortcut("quickOpen")})` : "Search conversations…")}
						>
							<Search size={14} {...ICON} />
						</button>
					)}

					{detail && (
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								type="button"
								aria-label="Cloud conversation actions"
								data-cloud-overflow=""
								className="inline-flex size-7 items-center justify-center rounded-[6px] ws-ghost"
							>
								<Ellipsis size={14} {...ICON} />
							</DropdownMenuTrigger>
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
										<Download size={12} {...ICON} />
									</DropdownMenuIcon>
									Export NDJSON
								</DropdownMenuItem>
								{canSeal && !isSealed && (
									<DropdownMenuItem disabled={ctrl.sealing} onClick={() => setConfirmSeal(true)} data-cloud-menu-seal="">
										<DropdownMenuIcon>
											<Lock size={12} {...ICON} />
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
					<div className="mx-auto w-full max-w-[780px] space-y-2">
						{isSealed && (
							<div data-cloud-sealed-banner="">
								<Callout tone="neutral" title="Conversation sealed (read-only)">
									<p className="text-[12px] text-muted">
										This Cloud Conversation is irreversibly sealed for export.
										{detail?.sealedEntryCount != null && ` ${detail.sealedEntryCount} entries`}
										{detail?.sealedInboxCount ? ` + ${detail.sealedInboxCount} queued` : ""}
										{detail?.sealedSha256 ? ` · sha256 ${detail.sealedSha256.slice(0, 12)}…` : ""}
										{hasVerifiedExport
											? " · Export checksum verified (confirm backup saved when deleting)."
											: " Export and verify NDJSON checksum before deleting."}
									</p>
								</Callout>
							</div>
						)}
						{isSealPending && (
							<div data-cloud-seal-pending-banner="">
								<Callout tone="yellow" title="Sealing confirmation in progress (read-only)">
									<p className="text-[12px] text-muted">
										This Cloud Conversation is finalizing its seal manifest. New messages, edits, and deletion are paused until sealing
										completes or reconciles.
									</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && isDrainMode && (
							<div data-cloud-drain-banner="">
								<Callout tone="yellow" title="Cloud Conversations in drain mode (read-only)">
									<p className="text-[12px] text-muted">
										New messages are paused while this server drains Cloud Conversations.
										{isPausedExec ? " Execution is paused." : ""} You can inspect transcripts, seal, and export verified NDJSON before
										deleting.
									</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && !isDrainMode && isPausedExec && (
							<div data-cloud-paused-banner="">
								<Callout tone="yellow" title="Cloud execution paused">
									<p className="text-[12px] text-muted">
										Cloud execution is temporarily paused by the server administrator. You can inspect transcripts and export NDJSON.
									</p>
								</Callout>
							</div>
						)}
						{!isSealed && !isSealPending && !isDrainMode && !isPausedExec && !acceptsNew && (
							<div data-cloud-frozen-banner="">
								<Callout tone="yellow" title="New cloud messages paused">
									<p className="text-[12px] text-muted">
										This server is not accepting new Cloud Conversations or messages right now. You can inspect transcripts and export
										NDJSON.
									</p>
								</Callout>
							</div>
						)}
						{detail?.archiveState === "desynced" && !isSealed && (
							<div data-cloud-desync-banner="">
								<Callout tone="yellow" title="Archive mirror needs repair">
									<div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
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
											<RefreshCw size={12} {...ICON} className={ctrl.repairing ? "animate-spin" : undefined} />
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
									<div className="flex items-center justify-between gap-2 text-[12px] text-muted">
										<span>
											{activeExportNotice.incomplete
												? (activeExportNotice.verificationError ??
													"Server flagged X-Pika-Export-Incomplete. Sealed deletion remains blocked until a complete export is verified.")
												: !activeExportNotice.verified
													? (activeExportNotice.verificationError ??
														"Export checksum verification failed. Sealed deletion remains blocked.")
													: `Export checksum verified for ${activeExportNotice.count ?? 0} records${activeExportNotice.sha256 ? ` · sha256 ${activeExportNotice.sha256.slice(0, 12)}…` : ""}. Confirm the file saved locally before deleting.`}
										</span>
										<button
											type="button"
											onClick={ctrl.clearExportNotice}
											aria-label="Dismiss export notice"
											className="rounded-[4px] p-1 text-subtle hover:bg-hover hover:text-ink"
										>
											<X size={12} {...ICON} />
										</button>
									</div>
								</Callout>
							</div>
						)}
					</div>
				</div>
			)}

			{/* Transcript / empty draft canvas */}
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-5" data-cloud-transcript="">
				<div className="mx-auto flex w-full max-w-[780px] flex-col gap-4">
					{isDraft ? (
						<div className="flex flex-col items-center justify-center py-14 text-center" data-cloud-draft-empty="">
							<KubaiConversationHero size={48} className="mb-3" />
							<h2 className="text-[18px] font-semibold tracking-[-0.02em] text-ink">
								{isReadOnly
									? isDrainMode
										? "Cloud Conversations are draining"
										: isPausedExec
											? "Cloud execution is paused"
											: "New cloud messages paused"
									: "Start a conversation"}
							</h2>
							<p className="mt-1.5 max-w-[440px] text-[13px] leading-[1.55] text-muted">
								{isReadOnly
									? "Select an existing conversation in the sidebar to inspect transcripts or export NDJSON."
									: "Cloud-hosted chat that works anywhere — no local node needed. Pick a model and toggle Memory, Web, or MCP tools below."}
							</p>
							{!isDrainMode && !ctrl.loadingModels && providers.length === 0 && (
								<div className="mt-4 flex flex-col items-center gap-2.5">
									{ctrl.modelsError && ctrl.modelsErrorCode !== "magpie_cloud_unconfigured" && (
										<p
											role="alert"
											data-cloud-models-error=""
											className="max-w-[460px] rounded-[8px] border border-yellow/30 bg-yellow-soft px-3 py-2 text-[12px] leading-snug text-yellow"
										>
											Could not load cloud models: {ctrl.modelsError}
										</p>
									)}
									<div className="flex flex-wrap items-center justify-center gap-2">
										{ctrl.modelsError && (
											<Button
												type="button"
												variant="outline"
												onClick={() => void ctrl.refreshModels()}
												data-cloud-retry-models=""
											>
												<RefreshCw size={13} {...ICON} />
												<span>Retry loading models</span>
											</Button>
										)}
										{onOpenCloudSettings && (
											<Button type="button" variant="outline" onClick={onOpenCloudSettings} data-cloud-configure-magpie="">
												<Settings size={13} {...ICON} />
												<span>Configure Magpie Gateway</span>
											</Button>
										)}
									</div>
								</div>
							)}
						</div>
					) : detailFailed ? (
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-center" role="alert" data-cloud-detail-error="">
							<p className="text-[13px] text-muted">{ctrl.actionError}</p>
							<Button type="button" size="sm" variant="outline" onClick={ctrl.retryLoadActive} data-cloud-retry-load="">
								<RefreshCw size={12} {...ICON} />
								<span>Retry</span>
							</Button>
						</div>
					) : detailLoading ? (
						<div
							className="flex items-center justify-center gap-2 py-12 text-[13px] text-subtle"
							role="status"
							data-cloud-loading-detail=""
						>
							<WorkingRing size={12} />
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
								<div className="flex items-center justify-center gap-2 py-12 text-[13px] text-subtle" role="status">
									<WorkingRing size={12} />
									<span>Loading conversation…</span>
								</div>
							) : ctrl.messages.length === 0 && !running && !isQueuedWithoutActiveRun ? (
								<p className="py-8 text-center text-[13px] text-subtle">No messages yet. Send a message below to begin.</p>
							) : (
								ctrl.messages.map((entry) => <CloudTranscriptEntry key={entry.id} entry={entry} />)
							)}

							<LiveCloudStream streaming={ctrl.streaming} running={running} />

							{isQueuedWithoutActiveRun && !detail?.lastError && (
								<div
									role="status"
									data-cloud-queued-notice=""
									className="flex items-center justify-between gap-2 rounded-[8px] border border-line bg-soft px-3.5 py-2.5 text-[12px] text-muted"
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
									className="rounded-[8px] border border-red/25 bg-red-soft px-3.5 py-2.5 text-[12px] text-red"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="flex items-center gap-1.5 font-medium">
											<AlertTriangle size={13} {...ICON} />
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
			</div>

			{/* Bottom Composer dock (Graphite Flat Compact `.surface-composer`) */}
			<div className="shrink-0 px-5 pt-2 pb-4">
				<div className="mx-auto w-full max-w-[780px] space-y-2">
					{(ctrl.actionError || imageError) && (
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
										<Settings size={12} {...ICON} />
										<span>Open Model Settings</span>
									</Button>
								</div>
							)}
						</div>
					)}

					{isReadOnly ? (
						<div
							className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-soft px-4 py-3 text-[13px] text-muted"
							data-cloud-readonly-composer=""
						>
							<span className="flex items-center gap-2">
								<Lock size={14} {...ICON} className="shrink-0 text-subtle" />
								<span>
									{isSealed
										? "This conversation is sealed and read-only."
										: isDrainMode
											? "Cloud Conversations are in drain mode — sending new messages is disabled."
											: isPausedExec
												? "Cloud execution is paused — sending new messages is temporarily disabled."
												: "This server is not accepting new Cloud messages right now."}
								</span>
							</span>
							{detail && (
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
											<Lock size={12} {...ICON} />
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
										<Download size={12} {...ICON} />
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
							)}
						</div>
					) : (
						<>
							<div
								onDragOver={(event) => {
									if (!imagesEnabled) return;
									event.preventDefault();
									setDragActive(true);
								}}
								onDragLeave={() => setDragActive(false)}
								onDrop={handleDrop}
								className={cx(
									"surface-composer rounded-[14px] border border-line-strong bg-raised transition-colors duration-[120ms]",
									dragActive && "border-accent bg-accent-soft/20",
								)}
								data-cloud-composer=""
							>
								{/* Stage 4 image attachment strip + pre-send encoded size feedback */}
								{images.length > 0 && (
									<div className="flex flex-wrap items-center gap-2 border-b border-line px-3 pt-2.5 pb-2" data-cloud-image-strip="">
										{images.map((img, idx) => (
											<div
												key={`${img.name}-${idx}`}
												data-cloud-image-chip={idx}
												className="inline-flex items-center gap-2 rounded-[6px] border border-line bg-soft py-1 pr-1.5 pl-1.5 text-[12px]"
											>
												<img src={`data:${img.mimeType};base64,${img.data}`} alt={img.name} className="size-7 rounded-[4px] object-cover" />
												<div className="min-w-0 max-w-[140px]">
													<div className="truncate font-medium text-ink">{img.name}</div>
													<div className="text-[11px] text-subtle tnum">
														{formatCloudKiB(img.encodedBase64Bytes)}
														{img.downscaled ? " · resized" : ""}
													</div>
												</div>
												<button
													type="button"
													aria-label={`Remove ${img.name}`}
													onClick={() => {
														bumpDraftEditGen(activeComposerKey);
														updateBucket(activeComposerKey, (prev) => ({
															...prev,
															images: prev.images.filter((_, i) => i !== idx),
														}));
													}}
													className="inline-flex size-5 items-center justify-center rounded-[4px] text-subtle hover:bg-hover hover:text-ink"
												>
													<X size={12} {...ICON} />
												</button>
											</div>
										))}
										<span
											data-cloud-wire-budget=""
											className={cx("ml-auto font-mono text-[11px] tnum", wireBudget.exceeds ? "font-medium text-red" : "text-subtle")}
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
										className={cx(
											"flex items-start gap-1.5 border-b border-line px-3 py-1.5 text-[12px]",
											wireBudget.severity === "error" ? "bg-red-soft text-red" : "bg-yellow-soft text-yellow",
										)}
									>
										<AlertTriangle size={13} {...ICON} className="mt-0.5 shrink-0" />
										<span>{wireBudget.warning}</span>
									</div>
								)}

								{/* Textarea */}
								<div className="px-3.5 pt-3 pb-1.5">
									<textarea
										ref={textareaRef}
										rows={2}
										value={draft}
										onChange={(event) => {
											if (retryDeliveryRef.current?.conversationId === detail?.id) {
												retryDeliveryRef.current = null;
											}
											const nextText = event.target.value;
											bumpDraftEditGen(activeComposerKey);
											updateBucket(activeComposerKey, (prev) => ({ ...prev, text: nextText }));
										}}
										onKeyDown={handleKeyDown}
										onPaste={handlePaste}
										disabled={ctrl.sending || detailLoading || detailFailed}
										placeholder={running ? "Send a follow-up or steering message…" : "Ask anything in the cloud…"}
										aria-label="Cloud conversation message"
										data-cloud-composer-input=""
										className="max-h-[192px] min-h-[44px] w-full resize-none bg-transparent text-[14px] leading-[1.5] text-ink outline-none placeholder:text-subtle"
									/>
								</div>

								{/* Borderless interior controls row */}
								<div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 pt-1 pb-2">
									<div className="flex flex-wrap items-center gap-1">
										{imagesEnabled && (
											<>
												<input
													ref={fileInputRef}
													type="file"
													accept="image/png,image/jpeg,image/webp"
													multiple
													onChange={handleFileChange}
													className="hidden"
													data-cloud-image-input=""
												/>
												<button
													type="button"
													disabled={processingImages || images.length >= CLOUD_MAX_IMAGES}
													onClick={() => fileInputRef.current?.click()}
													aria-label="Attach image"
													data-cloud-attach-image=""
													{...tip(
														images.length >= CLOUD_MAX_IMAGES
															? `Max ${CLOUD_MAX_IMAGES} images per message`
															: "Attach image (resized client-side to ≤512 KiB)",
													)}
													className="inline-flex h-[28px] items-center gap-1 rounded-[6px] px-2 text-[12px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-45"
												>
													<ImagePlus size={14} {...ICON} />
												</button>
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
											className="relative inline-flex items-center"
										>
											<button
												type="button"
												onClick={handleModelTriggerClick}
												aria-haspopup="dialog"
												aria-expanded={modelPickerOpen}
												aria-label="Select cloud model"
												data-cloud-model-trigger=""
												className={cx(
													"inline-flex h-[28px] max-w-[220px] items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium text-ink transition-colors duration-[120ms] hover:bg-hover",
													modelPickerOpen && "bg-hover",
												)}
											>
												<MakerLogo maker={activeMaker} size={13} />
												<span className="truncate">{activeCleanModel.title}</span>
												<ChevronDown size={11} {...ICON} className="shrink-0 text-subtle" />
											</button>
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
										<ThinkingEffortPicker value={activeThinking} onChange={handleThinkingChange} includeMax />

										{/* Service tier (standard | fast | flex) — OpenAI-family protocols only */}
										{supportsServiceTier && (
											<DropdownMenu modal={false}>
												<DropdownMenuTrigger
													type="button"
													aria-label={`Service tier: ${TIER_META[activeServiceTier].name}`}
													data-cloud-service-tier=""
													className="inline-flex h-[28px] items-center gap-1 rounded-[6px] px-2 text-[12px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
												>
													<ServiceTierIcon tier={activeServiceTier} size={12} />
													<span>{TIER_META[activeServiceTier].name}</span>
													<ChevronDown size={11} {...ICON} className="opacity-65" />
												</DropdownMenuTrigger>
												<DropdownMenuContent side="top" align="start" sideOffset={6} className="min-w-[164px]">
													{SERVICE_TIERS.map((tier) => (
														<DropdownMenuItem key={tier} onClick={() => handleServiceTierChange(tier)} data-cloud-tier-option={tier}>
															<DropdownMenuIcon>
																{tier === activeServiceTier ? <Check size={12} {...ICON} /> : <ServiceTierIcon tier={tier} size={12} />}
															</DropdownMenuIcon>
															<span>{TIER_META[tier].name}</span>
														</DropdownMenuItem>
													))}
												</DropdownMenuContent>
											</DropdownMenu>
										)}

										{/* Response language */}
										<ComposerLanguagePicker
											{...(activeLanguage ? { language: activeLanguage } : {})}
											onSelect={handleLanguageChange}
											compact
										/>
									</div>

									{/* Tools + Submit / Abort */}
									<div className="flex flex-wrap items-center gap-1">
										<div className="flex items-center gap-1" role="group" aria-label="Cloud tools" data-cloud-tools="">
											{CLOUD_TOOL_ITEMS.map((item) => {
												const capabilityMissing = Boolean(item.capability && !capabilities.has(item.capability));
												const lockedOut =
													(item.key === "memory" && dataAccessMode === "external_tools") ||
													((item.key === "web" || item.key === "mcp") && dataAccessMode === "private_memory");
												const enabled = !lockedOut && !capabilityMissing && Boolean(activeTools[item.key]);
												const tooltip = lockedOut
													? item.key === "memory"
														? "Locked out: conversation uses External Tools (Web/MCP)"
														: "Locked out: conversation uses Private Memory"
													: capabilityMissing
														? `${item.label} is not advertised by this server`
														: item.description;
												return (
													<button
														key={item.key}
														type="button"
														aria-pressed={enabled}
														disabled={capabilityMissing || lockedOut || detailLoading}
														onClick={() => handleToggleTool(item.key)}
														data-cloud-tool={item.key}
														data-active={enabled ? "true" : undefined}
														data-locked={lockedOut ? "true" : undefined}
														{...tip(tooltip)}
														className={cx(
															"inline-flex h-[26px] items-center gap-1 rounded-[6px] px-2 text-[12px] transition-colors duration-[120ms] outline-none focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45",
															enabled
																? "bg-soft font-medium text-ink ring-1 ring-inset ring-line-strong"
																: "text-subtle hover:bg-hover hover:text-ink",
														)}
													>
														{lockedOut ? <Lock size={11} {...ICON} /> : <item.Icon size={12} {...ICON} />}
														<span>{item.label}</span>
													</button>
												);
											})}
										</div>

										{running && detail && (
											<>
												<DropdownMenu modal={false}>
													<DropdownMenuTrigger
														type="button"
														aria-label={`Delivery mode: ${delivery === "steer" ? "Steer" : "Follow up"}`}
														data-cloud-delivery-trigger=""
														className="inline-flex h-[28px] items-center gap-1 rounded-[6px] px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
													>
														<span>{delivery === "steer" ? "Steer" : "Follow up"}</span>
														<ChevronDown size={11} {...ICON} />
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

												<button
													type="button"
													onClick={() => void ctrl.sendCommand(detail.id, { type: "abort" })}
													aria-label="Abort run"
													data-cloud-abort=""
													{...tip("Abort active turn")}
													className="inline-flex size-7 items-center justify-center rounded-[6px] bg-red-soft text-red transition-colors hover:bg-red/20"
												>
													<Square size={12} fill="currentColor" {...ICON} />
												</button>
											</>
										)}

										<button
											type="button"
											disabled={!canSubmit}
											onClick={() => void handleSubmit()}
											aria-label="Send cloud message"
											data-cloud-send=""
											className="inline-flex size-7 items-center justify-center rounded-[6px] bg-ink text-page transition-opacity duration-[120ms] hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-30"
										>
											<ArrowUp size={14} {...ICON} />
										</button>
									</div>
								</div>
							</div>
						</>
					)}
				</div>
			</div>

			{confirmDelete && detail && (
				<CloudDeleteConfirmDialog
					conversation={detail}
					drainMode={isDrainMode}
					verifiedReceipt={verifiedReceipt}
					hasVerifiedExport={hasVerifiedExport}
					onVerifyLocalFile={ctrl.verifyLocalBackupFile}
					onConfirm={(opts) => {
						setConfirmDelete(false);
						void ctrl.deleteConversation(detail, opts);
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
					<p className="text-[13px] text-muted">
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
					<p className="text-[13px] text-muted" data-cloud-confirm-external-tools="">
						Enabling {confirmExternalTool.tool === "web" ? "Web" : "MCP"} immediately and irreversibly locks this conversation to{" "}
						<strong className="font-medium text-ink">External Tools</strong> and permanently disables Private Memory, even if you turn it
						off later.
					</p>
				</ConfirmDialog>
			)}
		</section>
	);
}
