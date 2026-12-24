import { useId, useMemo, useState, type FormEvent } from "react";
import { Button } from "../../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { FolderPathField, type FolderQuickRoot } from "../chrome/FolderPathField";
import { homePath } from "../client";
import { LIMITS, type AgentThinkingLevel, type Requests, type ServiceTier } from "../contract";
import { expandHome } from "../files";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { findModelMetadata, loadDefaultLanguage, loadModelPreferences, saveLastSelection, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker";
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
		const effectiveThinking: AgentThinkingLevel | undefined = activeModelMeta?.reasoning === false ? undefined : thinking;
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
				...(trimmedProvider ? { provider: trimmedProvider } : {}),
				...(trimmedModel ? { model: trimmedModel } : {}),
				...(effectiveThinking ? { thinking: effectiveThinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
				...(defaultLanguage ? { language: defaultLanguage } : {}),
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
						<label htmlFor={cwdId} className="block text-[12px] font-medium text-muted">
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
						<label htmlFor={nameId} className="block text-[12px] font-medium text-muted">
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
						<div className="text-[12px] font-medium text-muted">
							Model &amp; thinking <span className="font-normal text-subtle">(optional)</span>
						</div>
						<div className="flex flex-wrap items-center gap-1.5 rounded-[4px] border border-line bg-soft px-2 py-1.5">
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
								disabled={busy}
								side="bottom"
								align="start"
							/>
							{(provider || model || thinking || serviceTier) && (
								<button
									type="button"
									disabled={busy}
									onClick={() => {
										setProvider(undefined);
										setModel(undefined);
										setThinking(undefined);
										setServiceTier(undefined);
									}}
									className="ml-auto text-[11px] text-subtle hover:text-ink"
									data-spawn-reset-model=""
								>
									Use default
								</button>
							)}
						</div>
					</div>
					{error && (
						<p role="alert" className="text-[13px] text-red" data-spawn-error="">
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
