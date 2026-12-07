import { useId, useMemo, useState, type FormEvent } from "react";
import { Button } from "../../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { FolderPathField, type FolderQuickRoot } from "../chrome/FolderPathField";
import { homePath } from "../client";
import { LIMITS, type AgentThinkingLevel, type Requests, type ServiceTier } from "../contract";
import { expandHome } from "../files";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { findModelMetadata, loadModelPreferences, saveLastSelection, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker";

const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function AgentSpawnDialog({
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

	const handleSelectModel = (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier) => {
		setProvider(nextProvider);
		setModel(nextModelId);
		if (nextServiceTier) setServiceTier(nextServiceTier);
		setPrefs((current) =>
			saveLastSelection(
				{
					provider: nextProvider,
					modelId: nextModelId,
					...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
				},
				current,
			),
		);
	};

	const handleSelectThinking = (nextThinking: AgentThinkingLevel) => {
		setThinking(nextThinking);
		setPrefs((current) => saveLastSelection({ thinking: nextThinking }, current));
	};

	const handleSelectServiceTier = (nextTier: ServiceTier) => {
		setServiceTier(nextTier);
		setPrefs((current) => saveLastSelection({ serviceTier: nextTier }, current));
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const expanded = expandHome(cwd.trim(), home);
		if (!expanded) {
			setError("Working directory must be an absolute path or start with ~.");
			return;
		}
		const trimmedName = name.trim();
		if (trimmedName.length > LIMITS.maxAgentName) {
			setError(`Name must be at most ${LIMITS.maxAgentName} characters.`);
			return;
		}
		const trimmedProvider = (provider ?? "").trim();
		const trimmedModel = (model ?? "").trim();
		const trimmedThinking = activeModelMeta?.reasoning === false ? "" : (thinking ?? "").trim();
		if (trimmedProvider && !trimmedModel) {
			setError("Provider requires a model.");
			return;
		}
		if (trimmedProvider && !IDENT_RE.test(trimmedProvider)) {
			setError("Provider must start with an alphanumeric character (no leading '-').");
			return;
		}
		if (trimmedModel && !IDENT_RE.test(trimmedModel)) {
			setError("Model must start with an alphanumeric character (no leading '-').");
			return;
		}
		if (trimmedThinking && !IDENT_RE.test(trimmedThinking)) {
			setError("Thinking level must start with an alphanumeric character.");
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await onSpawn({
				cwd: expanded.length > 1 ? expanded.replace(/\/+$/, "") : expanded,
				...(trimmedName ? { name: trimmedName } : {}),
				...(trimmedProvider ? { provider: trimmedProvider } : {}),
				...(trimmedModel ? { model: trimmedModel } : {}),
				...(trimmedThinking ? { thinking: trimmedThinking } : {}),
				...(serviceTier ? { serviceTier } : {}),
			});
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[460px]" data-agent-spawn-dialog="">
				<DialogTitle>New Agent on {nodeName}</DialogTitle>
				<DialogDescription>Start a managed pi session on {nodeName} with a custom directory or name.</DialogDescription>
				<form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3">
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
							onChange={(event) => {
								setName(event.target.value);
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
								disabled={busy}
								onSelect={handleSelectModel}
								{...(serviceTier ? { serviceTier } : {})}
								onChangeServiceTier={handleSelectServiceTier}
								canManageProviders={canManageProviders}
								onConnectProvider={onConnectProvider}
								preferences={prefs}
								onPreferencesChange={setPrefs}
								side="bottom"
								align="start"
							/>
							<ThinkingEffortPicker
								value={thinking}
								onChange={handleSelectThinking}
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
