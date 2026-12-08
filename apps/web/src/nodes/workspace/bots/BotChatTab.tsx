import { ArrowRightLeft, Shield } from "lucide-react";
import { useMemo, useState } from "react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { KubaiBotsEmptyHero } from "../../../components/KubaiIcons";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import type { AgentThreadState, NodeView } from "../../client";
import {
	type AgentCommand,
	type AgentImage,
	type AgentInfo,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type BotRecord,
	type ClientRole,
	type ServiceTier,
	type StopTaskTarget,
} from "../../contract";
import type { AgentMutationMeta } from "../../optimistic-ledger";
import { AgentThreadView } from "../AgentThreadView";
import { ComposerDock, type ComposerSubmitPayload } from "../ComposerDock";
import {
	type HarnessModelProvider,
	isThinkingLevel,
	loadModelPreferences,
	type ModelSelection,
	parseModelKey,
	saveLastSelection,
} from "../modelPreferences";
import { BOT_PERMISSION_LABEL, errorText } from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export interface BotChatSpawnInput {
	message: string;
	images?: AgentImage[];
	provider?: string;
	model?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
}

export interface BotChatTabProps {
	bot: BotRecord;
	hostNode: NodeView | undefined;
	hostSupportsBot: boolean;
	chatAgent: AgentInfo | undefined;
	chatThread: AgentThreadState | undefined;
	providers: readonly HarnessModelProvider[];
	clientRole?: ClientRole;
	mutationMeta?: AgentMutationMeta;
	availableCommands?: readonly AgentSlashCommand[];
	supportsAtomicConfig?: boolean;
	storeOwnedOptimistic?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	onSpawnChat: (input: BotChatSpawnInput) => Promise<void>;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	onRequestMoveMachine: () => void;
	hasOtherOnlineNodes: boolean;
}

/** Finds the best matching provider ID for a bare model ID (preferring configured providers). */
function lookupProviderForModelId(modelId: string, providers: readonly HarnessModelProvider[]): string | undefined {
	const configured = providers.find((p) => p.configured && p.models.some((m) => m.id === modelId));
	if (configured) return configured.providerId;
	const any = providers.find((p) => p.models.some((m) => m.id === modelId));
	return any?.providerId;
}

/**
 * Resolves the initial `(provider, modelId)` selection for a bot's Chat tab:
 * - Splits `"provider/model"` strings properly (never pairing them with `lastModel.provider`).
 * - Looks up the provider for bare model IDs in `providers` (leaving `provider` unset if unknown,
 *   never pairing a bare model ID with an unrelated `lastModel.provider`).
 * - Falls back to `lastModel` only when `defaultModel` is unset.
 */
export function resolveBotChatModelSelection(
	defaultModel: string | null | undefined,
	providers: readonly HarnessModelProvider[],
	lastModel: ModelSelection | undefined,
): { provider?: string; modelId?: string } {
	const trimmed = typeof defaultModel === "string" ? defaultModel.trim() : "";
	if (trimmed) {
		const parsed = parseModelKey(trimmed);
		if (parsed) {
			if (providers.length > 0 && !providers.some((p) => p.providerId === parsed.provider)) {
				const exactModelProvider = lookupProviderForModelId(trimmed, providers);
				if (exactModelProvider) {
					return { provider: exactModelProvider, modelId: trimmed };
				}
			}
			return { provider: parsed.provider, modelId: parsed.modelId };
		}
		const matchedProvider = lookupProviderForModelId(trimmed, providers);
		return matchedProvider ? { provider: matchedProvider, modelId: trimmed } : { modelId: trimmed };
	}
	return lastModel ? { provider: lastModel.provider, modelId: lastModel.modelId } : {};
}

export function BotChatTab({
	bot,
	hostNode,
	hostSupportsBot,
	chatAgent,
	chatThread,
	providers,
	clientRole,
	mutationMeta,
	availableCommands,
	supportsAtomicConfig = false,
	storeOwnedOptimistic = false,
	onConnectProvider,
	onSpawnChat,
	onAttach,
	onDetach,
	onLoadMore,
	onReadEntry,
	onCommand,
	onPrewarm,
	onRespond,
	onStop,
	onStopTask,
	onChangeServiceTier,
	onRequestMoveMachine,
	hasOtherOnlineNodes,
}: BotChatTabProps) {
	const [prefs, setPrefs] = useState(() => loadModelPreferences());
	const initialSelection = resolveBotChatModelSelection(bot.defaultModel, providers, prefs.lastModel);
	const [provider, setProvider] = useState<string | undefined>(() => initialSelection.provider);
	const [modelId, setModelId] = useState<string | undefined>(() => initialSelection.modelId);
	const [thinking, setThinking] = useState<AgentThinkingLevel | undefined>(() =>
		isThinkingLevel(bot.defaultThinking) ? bot.defaultThinking : isThinkingLevel(prefs.lastThinking) ? prefs.lastThinking : "medium",
	);
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	const [spawning, setSpawning] = useState(false);
	const [spawnError, setSpawnError] = useState<string | undefined>();

	// If `bot.defaultModel` was a bare model ID before `providers` loaded, resolve its provider once available.
	const effectiveProvider = useMemo(() => {
		if (provider) return provider;
		if (!modelId) return undefined;
		return lookupProviderForModelId(modelId, providers);
	}, [modelId, provider, providers]);

	const hostReady = Boolean(hostNode && hostNode.link.kind === "ready");
	const hostOnline = Boolean(hostNode?.info.online);
	const home = hostNode?.link.kind === "ready" ? hostNode.link.welcome.home : "/";

	const effectiveChatAgent = useMemo<AgentInfo | undefined>(() => {
		if (!chatAgent) return undefined;
		return chatAgent.botPermissionMode ? chatAgent : { ...chatAgent, botPermissionMode: bot.permissionMode };
	}, [bot.permissionMode, chatAgent]);

	if (!hostNode || !hostOnline || !hostReady || !hostSupportsBot) {
		const headline = !bot.hostNodeId
			? "No host machine assigned"
			: !hostNode || !hostOnline
				? `${hostNode?.info.name ?? bot.hostNodeId} is offline`
				: !hostReady
					? `Connecting to ${hostNode.info.name}…`
					: `${hostNode.info.name} needs a newer pika-node`;
		const body = !bot.hostNodeId
			? "Assign this bot to an online machine to start direct chat and run automations."
			: !hostNode || !hostOnline
				? "Direct chat requires this bot's assigned host machine to be online. You can wait for it to reconnect or explicitly move the bot to another machine."
				: !hostReady
					? "Pair or wait for the encrypted channel to this host machine to become ready before chatting."
					: "This machine's pika-node daemon does not advertise the `bot` capability yet. Update pika-node or move the bot to a supported machine.";

		return (
			<div className="flex min-h-0 flex-1 items-center justify-center p-8" data-bot-chat-offline="">
				<div className="max-w-[420px] space-y-3 text-center">
					<div className="flex justify-center">
						<KubaiBotsEmptyHero size={40} />
					</div>
					<h2 className="text-[14px] font-semibold text-ink">{headline}</h2>
					<p className="text-[13px] leading-[1.55] text-muted">{body}</p>
					<div className="pt-1">
						<Button type="button" variant="default" size="md" onClick={onRequestMoveMachine} data-bot-move-cta="">
							<ArrowRightLeft size={13} {...ICON} />
							<span>{hasOtherOnlineNodes ? "Move to another machine" : "Assign host machine"}</span>
						</Button>
					</div>
				</div>
			</div>
		);
	}

	if (effectiveChatAgent) {
		return (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-bot-chat-active={effectiveChatAgent.agentId}>
				<AgentThreadView
					node={hostNode.info.id}
					nodeName={hostNode.info.name}
					home={home}
					agent={effectiveChatAgent}
					thread={chatThread}
					connected={hostReady}
					clientRole={clientRole}
					providers={providers}
					availableCommands={availableCommands}
					mutationMeta={mutationMeta}
					supportsAtomicConfig={supportsAtomicConfig}
					storeOwnedOptimistic={storeOwnedOptimistic}
					onConnectProvider={onConnectProvider}
					onAttach={onAttach}
					onDetach={onDetach}
					onLoadMore={onLoadMore}
					onReadEntry={onReadEntry}
					onCommand={onCommand}
					onPrewarm={onPrewarm}
					onRespond={onRespond}
					onStop={onStop}
					onStopTask={onStopTask}
					onChangeServiceTier={onChangeServiceTier}
					hideHeader
				/>
			</div>
		);
	}

	const handleSubmitFirst = async (payload: ComposerSubmitPayload) => {
		setSpawning(true);
		setSpawnError(undefined);
		try {
			await onSpawnChat({
				message: payload.message,
				...(payload.images.length > 0 ? { images: payload.images } : {}),
				...(effectiveProvider && modelId ? { provider: effectiveProvider, model: modelId } : modelId ? { model: modelId } : {}),
				...(thinking ? { thinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
			});
		} catch (failure) {
			setSpawnError(errorText(failure));
			throw failure;
		} finally {
			setSpawning(false);
		}
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-5 py-8" data-bot-chat-draft="">
			<div className="mx-auto flex w-full max-w-[780px] flex-col gap-5">
				<div className="flex flex-col items-center space-y-2 text-center">
					<KubaiBotsEmptyHero size={44} />
					<h2 className="text-[16px] font-semibold tracking-[-0.015em] text-ink">{bot.name}</h2>
					{bot.description && <p className="max-w-[520px] text-[13px] leading-[1.5] text-muted">{bot.description}</p>}
					<div className="flex flex-wrap items-center justify-center gap-2 pt-0.5 text-[12px] text-subtle">
						<span className="inline-flex items-center gap-1 rounded-[4px] bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">
							<Shield size={11} {...ICON} />
							<span>{BOT_PERMISSION_LABEL[bot.permissionMode]}</span>
						</span>
						<span className={cx("inline-flex items-center gap-1.5 text-[12px] text-muted")}>
							<span className="size-1.5 rounded-full bg-green-glyph" aria-hidden="true" />
							<span>{hostNode.info.name}</span>
						</span>
					</div>
				</div>

				<ComposerDock
					providers={providers}
					provider={effectiveProvider}
					modelId={modelId}
					onSelectModel={(nextProvider, nextModelId, nextTier, nextThinking) => {
						setProvider(nextProvider);
						setModelId(nextModelId);
						if (nextTier) setServiceTier(nextTier);
						if (nextThinking) setThinking(nextThinking);
						setPrefs((cur) =>
							saveLastSelection(
								{
									provider: nextProvider,
									modelId: nextModelId,
									...(nextTier ? { serviceTier: nextTier } : {}),
									...(nextThinking ? { thinking: nextThinking } : {}),
								},
								cur,
							),
						);
					}}
					canManageProviders={clientRole === "admin"}
					onConnectProvider={onConnectProvider}
					thinking={thinking}
					onThinkingChange={(nextThinking) => {
						setThinking(nextThinking);
						setPrefs((cur) => saveLastSelection({ thinking: nextThinking }, cur));
					}}
					serviceTier={serviceTier}
					onChangeServiceTier={(nextTier) => {
						setServiceTier(nextTier);
						setPrefs((cur) => saveLastSelection({ serviceTier: nextTier }, cur));
					}}
					botPermissionMode={bot.permissionMode}
					availableCommands={availableCommands}
					slashCommandKind="bot"
					sending={spawning}
					disabled={!hostReady}
					error={spawnError}
					onDismissError={() => setSpawnError(undefined)}
					placeholder={`Message ${bot.name}…`}
					onSubmit={handleSubmitFirst}
					modelPreferences={prefs}
					onModelPreferencesChange={setPrefs}
					autoFocus
				/>
			</div>
		</div>
	);
}
