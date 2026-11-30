import { useId, useState, type FormEvent } from "react";
import { Button } from "../../components/ui-shadcn/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui-shadcn/dialog";
import { Input } from "../../components/ui-shadcn/input";
import { LIMITS, type Requests } from "../contract";
import { expandHome } from "../deck/RailDialogs";

const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function AgentSpawnDialog({
	nodeName,
	defaultCwd,
	home,
	onSpawn,
	onCancel,
}: {
	nodeName: string;
	defaultCwd: string;
	home: string;
	onSpawn: (params: Requests["agent.spawn"]) => Promise<void>;
	onCancel: () => void;
}) {
	const [cwd, setCwd] = useState(defaultCwd || home || "/");
	const [name, setName] = useState("");
	const [provider, setProvider] = useState("");
	const [model, setModel] = useState("");
	const [thinking, setThinking] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const cwdId = useId();
	const nameId = useId();
	const providerId = useId();
	const modelId = useId();
	const thinkingId = useId();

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
		const trimmedProvider = provider.trim();
		const trimmedModel = model.trim();
		const trimmedThinking = thinking.trim();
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
			});
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[460px]" data-agent-spawn-dialog="">
				<DialogTitle>New Agent (RPC) on {nodeName}</DialogTitle>
				<DialogDescription>Start a managed pi RPC session on {nodeName}.</DialogDescription>
				<form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3">
					<div>
						<label htmlFor={cwdId} className="block text-[12.5px] font-medium text-dk-ink">
							Working directory
						</label>
						<Input
							id={cwdId}
							value={cwd}
							onChange={(event) => setCwd(event.target.value)}
							placeholder="/path/to/repo"
							disabled={busy}
							autoFocus
							className="mt-1 font-mono text-[12.5px]"
							data-spawn-cwd=""
						/>
					</div>
					<div>
						<label htmlFor={nameId} className="block text-[12.5px] font-medium text-dk-ink">
							Name <span className="font-normal text-dk-ink-3">(optional)</span>
						</label>
						<Input
							id={nameId}
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder="Refactor auth flow"
							disabled={busy}
							className="mt-1"
							data-spawn-name=""
						/>
					</div>
					<div className="grid grid-cols-2 gap-2.5">
						<div>
							<label htmlFor={providerId} className="block text-[12.5px] font-medium text-dk-ink">
								Provider <span className="font-normal text-dk-ink-3">(optional)</span>
							</label>
							<Input
								id={providerId}
								value={provider}
								onChange={(event) => setProvider(event.target.value)}
								placeholder="anthropic"
								disabled={busy}
								className="mt-1"
								data-spawn-provider=""
							/>
						</div>
						<div>
							<label htmlFor={modelId} className="block text-[12.5px] font-medium text-dk-ink">
								Model <span className="font-normal text-dk-ink-3">(optional)</span>
							</label>
							<Input
								id={modelId}
								value={model}
								onChange={(event) => setModel(event.target.value)}
								placeholder="claude-sonnet-4"
								disabled={busy}
								className="mt-1"
								data-spawn-model=""
							/>
						</div>
					</div>
					<div>
						<label htmlFor={thinkingId} className="block text-[12.5px] font-medium text-dk-ink">
							Thinking <span className="font-normal text-dk-ink-3">(optional)</span>
						</label>
						<select
							id={thinkingId}
							value={thinking}
							onChange={(event) => setThinking(event.target.value)}
							disabled={busy}
							className="mt-1 h-8 w-full rounded-[4px] border border-dk-line-strong bg-dk-ground px-2 text-[13px] text-dk-ink outline-none focus:border-dk-accent"
							data-spawn-thinking=""
						>
							<option value="">Default</option>
							<option value="off">off</option>
							<option value="minimal">minimal</option>
							<option value="low">low</option>
							<option value="medium">medium</option>
							<option value="high">high</option>
							<option value="xhigh">xhigh</option>
						</select>
					</div>
					{error && (
						<p role="alert" className="text-[12.5px] text-dk-failed-ink" data-spawn-error="">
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
