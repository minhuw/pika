import { type FormEvent, useId, useMemo, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { FolderPathField, type FolderQuickRoot } from "../chrome/FolderPathField";
import { homePath } from "../client";
import { type AgentThinkingLevel, LIMITS, type Requests, type ServiceTier } from "../contract";
import { expandHome } from "../files";
import { ModelPickerPopover } from "./ModelPickerPopover";
import {
	findModelMetadata,
	type HarnessModelProvider,
	loadDefaultLanguage,
	loadModelPreferences,
	type ModelPreferences,
	saveLastSelection,
} from "./modelPreferences";
import { clampThinkingToSupported, ThinkingEffortPicker } from "./ThinkingEffortPicker";
import { errorMessage } from "./threadCanvasHooks";

const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function AgentSpawnDialog({
	nodeId,
	nodeName,
	defaultCwd,
	home,
	listFolders,
	quickRoots,
	onPickNative,
	providers = [],
	canManageProviders = false,
	onConnectProvider,
	sandboxSupported = false,
	sandboxDefault,
	projectId,
	projectLabel,
	onSpawn,
	onCancel,
}: {
	nodeId?: string;
	nodeName: string;
	defaultCwd: string;
	home: string;
	listFolders?: (dir: string) => Promise<string[]>;
	quickRoots?: readonly FolderQuickRoot[];
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	providers?: readonly HarnessModelProvider[];
	canManageProviders?: boolean;
	onConnectProvider?: (providerId?: string) => void;
	/** Show the command-sandbox toggle (node advertises the `sandbox` capability). */
	sandboxSupported?: boolean;
	/** Effective node default when supported (`diagnostic.defaultEnabled`); `undefined` while loading/unknown. */
	sandboxDefault?: boolean;
	/** Selected M:N logical Project ID (`proj_...`), or `null` when explicitly Unscoped; `undefined` when unlinked. */
	projectId?: string | null;
	/** Optional display label for `projectId` shown in the dialog. */
	projectLabel?: string;
	onSpawn: (params: Requests["agent.spawn"]) => Promise<void>;
	onCancel: () => void;
}) {
	const [cwd, setCwd] = useState(() => homePath(defaultCwd || home || "/", home));
	const [name, setName] = useState("");
	const [prefs, setPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [provider, setProvider] = useState<string | undefined>(() => prefs.lastModel?.provider);
	const [model, setModel] = useState<string | undefined>(() => prefs.lastModel?.modelId);
	const [thinking, setThinking] = useState<AgentThinkingLevel | undefined>(() => prefs.lastThinking);
	const [serviceTier, setServiceTier] = useState<ServiceTier | undefined>(() => prefs.lastServiceTier);
	// P1-2: the switch must never LOOK "on" for a node whose effective default
	// is off or unknown, and when `sandboxDefault` resolves asynchronously right
	// after opening it must update the derived state ONLY while untouched so user
	// toggles are never clobbered.
	const [sandboxOverride, setSandboxOverride] = useState<boolean | undefined>(undefined);
	const sandboxTouched = sandboxOverride !== undefined;
	const sandboxEnabled = sandboxOverride ?? sandboxDefault ?? false;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const cwdId = useId();
	const nameId = useId();

	const activeModelMeta = useMemo(() => findModelMetadata(providers, provider, model), [model, provider, providers]);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const expanded = expandHome(cwd.trim(), home);
		const trimmedName = name.trim();
		const trimmedProvider = (provider ?? "").trim();
		const trimmedModel = (model ?? "").trim();
		const effectiveThinking: AgentThinkingLevel | undefined =
			activeModelMeta?.reasoning === false
				? undefined
				: activeModelMeta?.thinkingLevels
					? clampThinkingToSupported(thinking, activeModelMeta.thinkingLevels)
					: thinking;
		const validationError = !expanded
			? "Working directory must be an absolute path or start with ~."
			: trimmedName.length > LIMITS.maxAgentName
				? `Name must be at most ${LIMITS.maxAgentName} characters.`
				: trimmedProvider && !trimmedModel
					? "Provider requires a model."
					: trimmedProvider && !IDENT_RE.test(trimmedProvider)
						? "Provider must start with an alphanumeric character (no leading '-')."
						: trimmedModel && !IDENT_RE.test(trimmedModel)
							? "Model must start with an alphanumeric character (no leading '-')."
							: undefined;
		if (validationError) {
			setError(validationError);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			const defaultLanguage = loadDefaultLanguage();
			await onSpawn({
				profile: { kind: "coding", cwd: expanded!.length > 1 ? expanded!.replace(/\/+$/, "") : expanded! },
				...(trimmedName ? { name: trimmedName } : {}),
				...(projectId !== undefined ? { projectId } : {}),
				...(trimmedProvider ? { provider: trimmedProvider } : {}),
				...(trimmedModel ? { model: trimmedModel } : {}),
				...(effectiveThinking ? { thinking: effectiveThinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
				...(defaultLanguage ? { language: defaultLanguage } : {}),
				...(sandboxSupported && sandboxTouched ? { sandbox: sandboxEnabled } : {}),
			});
		} catch (failure) {
			setError(errorMessage(failure));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[460px]" data-agent-spawn-dialog="">
				<DialogTitle>New Agent on {nodeName}</DialogTitle>
				<DialogDescription>Start a managed pi session on {nodeName} with a custom directory or name.</DialogDescription>
				<form onSubmit={(e) => void submit(e)} className="mt-3 space-y-3">
					<div>
						<label htmlFor={cwdId} className="block text-ui font-medium text-muted">
							Working directory
						</label>
						<FolderPathField
							id={cwdId}
							className="mt-1"
							value={cwd}
							onChange={(next) => {
								setCwd(next);
								if (error) setError(undefined);
							}}
							home={home}
							nodeName={nodeName}
							{...(listFolders ? { listFolders } : {})}
							{...(quickRoots ? { quickRoots } : {})}
							{...(onPickNative ? { onPickNative } : {})}
							placeholder="/path/to/repo or ~/project"
							disabled={busy}
							autoFocus
							invalid={Boolean(error)}
							browseTitle={`Choose working directory on ${nodeName}`}
							browseConfirmLabel="Select Folder"
							inputProps={{ "data-spawn-cwd": "" }}
						/>
					</div>
					<div>
						<label htmlFor={nameId} className="block text-ui font-medium text-muted">
							Name <span className="font-normal text-subtle">(optional)</span>
						</label>
						<Input
							id={nameId}
							value={name}
							onChange={(e) => {
								setName(e.target.value);
								if (error) setError(undefined);
							}}
							placeholder="Refactor auth flow"
							disabled={busy}
							className="mt-1"
							data-spawn-name=""
						/>
					</div>
					<div className="space-y-1.5">
						<div className="text-meta font-medium text-muted">
							Model &amp; thinking <span className="font-normal text-subtle">(optional)</span>
						</div>
						<div className="flex flex-wrap items-center gap-1.5 rounded-xs border border-line bg-soft px-2 py-1.5">
							<ModelPickerPopover
								providers={providers}
								provider={provider}
								modelId={model}
								{...(nodeId ? { nodeId } : {})}
								disabled={busy}
								onSelect={(nextProvider, nextModelId, nextServiceTier, nextThinking) => {
									setProvider(nextProvider);
									setModel(nextModelId);
									if (nextServiceTier) setServiceTier(nextServiceTier);
									if (nextThinking) setThinking(nextThinking);
									setPrefs((cur) =>
										saveLastSelection(
											{
												provider: nextProvider,
												modelId: nextModelId,
												...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
												...(nextThinking ? { thinking: nextThinking } : {}),
											},
											cur,
										),
									);
								}}
								{...(serviceTier ? { serviceTier } : {})}
								onChangeServiceTier={(nextTier) => {
									setServiceTier(nextTier);
									setPrefs((cur) => saveLastSelection({ serviceTier: nextTier }, cur));
								}}
								canManageProviders={canManageProviders}
								onConnectProvider={onConnectProvider}
								preferences={prefs}
								onPreferencesChange={setPrefs}
								side="bottom"
								align="start"
							/>
							<ThinkingEffortPicker
								value={thinking}
								onChange={(nextThinking) => {
									setThinking(nextThinking);
									setPrefs((cur) => saveLastSelection({ thinking: nextThinking }, cur));
								}}
								reasoningSupported={activeModelMeta?.reasoning}
								{...(activeModelMeta?.thinkingLevels ? { supportedLevels: activeModelMeta.thinkingLevels } : {})}
								disabled={busy}
								side="bottom"
								align="start"
							/>
							{(provider || model || thinking || serviceTier) && (
								<Button
									type="button"
									disabled={busy}
									onClick={() => {
										setProvider(undefined);
										setModel(undefined);
										setThinking(undefined);
										setServiceTier(undefined);
									}}
									className="ml-auto text-meta text-subtle hover:text-ink"
									data-spawn-reset-model=""
									variant="ghost"
									size="xs"
								>
									Use default
								</Button>
							)}
						</div>
					</div>
					{projectId !== undefined && (
						<div
							className="flex items-center justify-between gap-3 rounded-xs border border-line bg-soft px-2.5 py-1.5 text-meta"
							data-spawn-project-row=""
						>
							<span className="font-medium text-muted">Project</span>
							<span className="min-w-0 truncate font-medium text-ink" data-spawn-project-value="">
								{projectId === null ? "Unscoped" : (projectLabel ?? projectId)}
							</span>
						</div>
					)}
					{sandboxSupported && (
						<div
							className="flex items-center justify-between gap-3 rounded-xs border border-line bg-soft px-2.5 py-2"
							data-spawn-sandbox-row=""
						>
							<div className="min-w-0">
								<div className="text-ui font-medium text-ink">Command sandbox</div>
								<div className="text-meta text-muted" data-spawn-sandbox-state="">
									{sandboxTouched
										? sandboxEnabled
											? "On for this session (explicit)."
											: "Off for this session (explicit)."
										: sandboxDefault === true
											? "On by node default. Turning it off applies only to this session."
											: sandboxDefault === false
												? "Off by node default. Turning it on applies only to this session."
												: "Uses the node default for this session."}
								</div>
							</div>
							<Switch
								aria-label="Command sandbox"
								data-spawn-sandbox=""
								checked={sandboxEnabled}
								disabled={busy}
								onCheckedChange={(checked) => {
									setSandboxOverride(checked);
								}}
							/>
						</div>
					)}
					{error && (
						<p role="alert" className="text-talk text-red" data-spawn-error="">
							{error}
						</p>
					)}
					<DialogFooter>
						<DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>Cancel</DialogClose>
						<Button type="submit" disabled={busy} data-spawn-submit="">
							{busy ? "Starting…" : "Start Agent"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
