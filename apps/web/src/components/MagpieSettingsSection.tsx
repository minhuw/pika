import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BUTTON, Callout, cx, ErrorState, Pill, SkeletonLines } from "./ui";
import { ApiError, useApi, type MagpieSettingsResponse, type PutMagpieSettingsRequest } from "../lib/api";

export const MAGPIE_SETTINGS_KEY = ["settings", "magpie"] as const;

const INPUT =
	"h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none placeholder:text-subtle focus:border-accent disabled:opacity-55";

const OVERRIDE_INPUT =
	"h-7 w-full rounded-[4px] border border-line bg-page px-2 font-mono text-[11.5px] text-ink outline-none placeholder:text-subtle focus:border-accent disabled:opacity-55";

export interface MagpieSettingsSectionProps {
	/** Optional callback invoked after saving/clearing Magpie settings so live node model pickers refresh. */
	onSynced?: () => void;
}

export function MagpieSettingsSection({ onSynced }: MagpieSettingsSectionProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const onSyncedRef = useRef(onSynced);
	onSyncedRef.current = onSynced;
	const timersRef = useRef<number[]>([]);

	const urlInputId = useId();
	const keyInputId = useId();

	const query = useQuery({
		queryKey: MAGPIE_SETTINGS_KEY,
		queryFn: async () => {
			try {
				return await api.magpieSettings();
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 404) return null;
				throw cause;
			}
		},
		retry: false,
	});

	const [baseUrl, setBaseUrl] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [clearApiKey, setClearApiKey] = useState(false);
	const [overrides, setOverrides] = useState<Record<string, string>>({});
	const [dirty, setDirty] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [formError, setFormError] = useState<string | null>(null);

	const data = query.data;

	// Sync server values into local draft when first loaded or when not locally dirty.
	useEffect(() => {
		if (!data || dirty) return;
		setBaseUrl(data.baseUrl ?? "");
		setClearApiKey(false);
		const nextOverrides: Record<string, string> = {};
		for (const node of data.nodes) {
			nextOverrides[node.nodeId] = node.overrideBaseUrl ?? "";
		}
		for (const [nodeId, entry] of Object.entries(data.nodeOverrides ?? {})) {
			if (entry?.baseUrl) nextOverrides[nodeId] = entry.baseUrl;
		}
		setOverrides(nextOverrides);
	}, [data, dirty]);

	useEffect(() => {
		return () => {
			for (const id of timersRef.current) window.clearTimeout(id);
			timersRef.current = [];
		};
	}, []);

	const schedulePostSyncRefresh = () => {
		for (const id of timersRef.current) window.clearTimeout(id);
		timersRef.current = [];
		onSyncedRef.current?.();
		for (const delay of [900, 2400]) {
			const id = window.setTimeout(() => {
				void queryClient.invalidateQueries({ queryKey: MAGPIE_SETTINGS_KEY });
				onSyncedRef.current?.();
			}, delay);
			timersRef.current.push(id);
		}
	};

	const saveMutation = useMutation({
		mutationFn: (payload: PutMagpieSettingsRequest) => api.saveMagpieSettings(payload),
		onSuccess: (updated: MagpieSettingsResponse) => {
			queryClient.setQueryData(MAGPIE_SETTINGS_KEY, updated);
			setApiKey("");
			setClearApiKey(false);
			setBaseUrl(updated.baseUrl ?? "");
			const nextOverrides: Record<string, string> = {};
			for (const node of updated.nodes) {
				nextOverrides[node.nodeId] = node.overrideBaseUrl ?? "";
			}
			setOverrides(nextOverrides);
			setDirty(false);
			setFormError(null);
			const onlineCount = updated.nodes.filter((n) => n.online).length;
			setNotice(
				onlineCount > 0
					? `Saved revision #${updated.revision} — pushing to ${onlineCount} online ${onlineCount === 1 ? "node" : "nodes"}.`
					: `Saved revision #${updated.revision} — will sync automatically when nodes connect.`,
			);
			schedulePostSyncRefresh();
		},
		onError: (cause: unknown) => {
			setFormError(cause instanceof Error ? cause.message : String(cause));
		},
	});

	const clearMutation = useMutation({
		mutationFn: () => api.deleteMagpieSettings(),
		onSuccess: (updated: MagpieSettingsResponse) => {
			queryClient.setQueryData(MAGPIE_SETTINGS_KEY, updated);
			setBaseUrl("");
			setApiKey("");
			setClearApiKey(false);
			setOverrides({});
			setDirty(false);
			setFormError(null);
			setNotice(`Cleared Magpie settings (revision #${updated.revision}). Nodes will remove cached Magpie credentials.`);
			schedulePostSyncRefresh();
		},
		onError: (cause: unknown) => {
			setFormError(cause instanceof Error ? cause.message : String(cause));
		},
	});

	const busy = saveMutation.isPending || clearMutation.isPending;

	const syncedNodeCount = useMemo(() => {
		if (!data || !data.configured || data.revision <= 0) return 0;
		return data.nodes.filter((n) => n.syncedRevision === data.revision && !n.error).length;
	}, [data]);

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setFormError(null);
		setNotice(null);

		const nodeOverrides: Record<string, { baseUrl: string | null }> = {};
		const nodeIds = new Set<string>([...Object.keys(overrides), ...(data?.nodes.map((n) => n.nodeId) ?? [])]);
		for (const nodeId of nodeIds) {
			const val = (overrides[nodeId] ?? "").trim();
			if (val) {
				nodeOverrides[nodeId] = { baseUrl: val };
			} else {
				nodeOverrides[nodeId] = { baseUrl: null };
			}
		}

		const payload: PutMagpieSettingsRequest = {
			baseUrl: baseUrl.trim(),
			...(clearApiKey ? { clearApiKey: true } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
			nodeOverrides,
		};
		saveMutation.mutate(payload);
	};

	if (query.isPending) {
		return (
			<section aria-labelledby="magpie-settings-title" data-magpie-settings="">
				<h2 id="magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Magpie Gateway
				</h2>
				<div className="mt-4">
					<SkeletonLines lines={3} />
				</div>
			</section>
		);
	}

	if (query.isError) {
		return (
			<section aria-labelledby="magpie-settings-title" data-magpie-settings="">
				<h2 id="magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Magpie Gateway
				</h2>
				<div className="mt-3">
					<ErrorState error={query.error} onRetry={() => void query.refetch()} />
				</div>
			</section>
		);
	}

	if (data == null) {
		return (
			<section aria-labelledby="magpie-settings-title" data-magpie-settings="">
				<h2 id="magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Magpie Gateway
				</h2>
				<p className="mt-1 text-[13px] text-muted">
					This server version does not support synced Magpie vault settings yet. Update the Pika server or Worker to enable multi-node sync.
				</p>
			</section>
		);
	}

	return (
		<section aria-labelledby="magpie-settings-title" data-magpie-settings="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<h2 id="magpie-settings-title" className="text-[14px] font-semibold text-ink">
						Magpie Gateway
					</h2>
					{!data.vaultConfigured ? (
						<Pill tone="yellow">Vault key not set</Pill>
					) : data.configured ? (
						<Pill tone="green">
							AES-256-GCM · rev #{data.revision}
						</Pill>
					) : (
						<Pill tone="neutral">Not configured</Pill>
					)}
					{data.configured && data.nodes.length > 0 && (
						<span className="text-[11.5px] text-subtle tnum" data-magpie-sync-summary="">
							{syncedNodeCount}/{data.nodes.length} nodes synced
						</span>
					)}
				</div>
				<button
					type="button"
					disabled={query.isFetching || busy}
					onClick={() => {
						void query.refetch();
						onSyncedRef.current?.();
					}}
					className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
					data-magpie-refresh=""
				>
					{query.isFetching ? "Refreshing…" : "Refresh status"}
				</button>
			</div>

			<p className="mt-1 max-w-[72ch] text-[13px] text-muted">
				Configure Magpie once for your entire fleet. API keys are encrypted at rest with AES-256-GCM and synced automatically to online, reconnecting, and newly paired nodes.
			</p>

			{!data.vaultConfigured && (
				<div className="mt-3 max-w-[820px]">
					<Callout tone="yellow" title="PIKA_VAULT_KEY is not configured on the server">
						<p className="text-[12.5px]">
							Set the <code className="code-chip">PIKA_VAULT_KEY</code> Worker secret (or server env var) to encrypt and sync API keys. Local loopback gateways without an API key can still be saved.
						</p>
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-3 max-w-[820px]" role="status" data-magpie-notice="">
					<Callout title={notice} />
				</div>
			)}

			{formError && (
				<div className="mt-3 max-w-[820px]" role="alert" data-magpie-error="">
					<Callout tone="red">{formError}</Callout>
				</div>
			)}

			<form onSubmit={handleSubmit} className="mt-4 max-w-[820px]" data-magpie-form="">
				<div className="grid gap-3 sm:grid-cols-2">
					<div>
						<label htmlFor={urlInputId} className="mb-1 block text-[12px] font-medium text-ink">
							Default Gateway URL
						</label>
						<input
							id={urlInputId}
							type="url"
							value={baseUrl}
							disabled={busy}
							onChange={(event) => {
								setBaseUrl(event.target.value);
								setDirty(true);
							}}
							placeholder="https://magpie.example.com or http://127.0.0.1:3425"
							spellCheck={false}
							autoComplete="off"
							data-magpie-base-url=""
							className={cx(INPUT, "font-mono")}
						/>
						<p className="mt-1 text-[11px] text-subtle">
							Origin only (trailing <code className="font-mono">/v1</code> is stripped automatically).
						</p>
					</div>

					<div>
						<div className="mb-1 flex items-center justify-between gap-2">
							<label htmlFor={keyInputId} className="text-[12px] font-medium text-ink">
								API Key
							</label>
							{data.hasApiKey && (
								<button
									type="button"
									disabled={busy}
									onClick={() => {
										setClearApiKey((v) => !v);
										setApiKey("");
										setDirty(true);
									}}
									data-magpie-clear-key-toggle=""
									className="text-[11px] text-muted underline decoration-line-strong underline-offset-2 hover:text-ink"
								>
									{clearApiKey ? "Keep saved key" : `Clear saved (${data.keyHint ?? "••••"})`}
								</button>
							)}
						</div>
						<input
							id={keyInputId}
							type="password"
							value={apiKey}
							disabled={busy || clearApiKey}
							onChange={(event) => {
								setApiKey(event.target.value);
								setDirty(true);
							}}
							placeholder={
								clearApiKey
									? "Saved key will be removed on save"
									: data.hasApiKey
										? `Saved (${data.keyHint ?? "••••"}) — leave blank to keep`
										: "sk-... (optional for local loopback)"
							}
							spellCheck={false}
							autoComplete="new-password"
							data-magpie-api-key=""
							className={cx(INPUT, "font-mono")}
						/>
						<p className="mt-1 text-[11px] text-subtle">
							Write-only from browser — plaintext is never returned after saving.
						</p>
					</div>
				</div>

				{/* Per-node sync status & optional URL override table (flat hairline style) */}
				<div className="mt-5 border-t border-line pt-4">
					<div className="flex items-baseline justify-between gap-2">
						<h3 className="text-[12.5px] font-semibold text-ink">Per-Node Sync &amp; URL Overrides</h3>
						<span className="text-[11px] text-subtle">
							Optional per-node override (e.g. <code className="font-mono">http://127.0.0.1:3425</code> on a local Mac)
						</span>
					</div>

					{data.nodes.length === 0 ? (
						<p className="mt-2 text-[12px] text-muted" data-magpie-no-nodes="">
							No nodes paired yet. Once saved, settings will sync automatically to any node you join.
						</p>
					) : (
						<div className="mt-2.5" data-magpie-nodes-table="">
							<div
								className="hidden grid-cols-[minmax(130px,180px)_minmax(0,1fr)_minmax(160px,220px)] items-end gap-3 border-b border-line-strong pb-1.5 text-[11px] font-medium text-subtle sm:grid"
								aria-hidden="true"
							>
								<span>Node</span>
								<span>Gateway URL Override</span>
								<span className="text-right">Sync Status</span>
							</div>
							<ul>
								{data.nodes.map((node) => {
									const isSyncedCurrent = data.configured && data.revision > 0 && node.syncedRevision === data.revision && !node.error;
									return (
										<li
											key={node.nodeId}
											data-magpie-node-row={node.nodeId}
											className="grid grid-cols-1 items-center gap-2 border-b border-line py-2 text-[12.5px] sm:grid-cols-[minmax(130px,180px)_minmax(0,1fr)_minmax(160px,220px)] sm:gap-3"
										>
											<div className="flex min-w-0 items-center gap-2">
												<span
													className={cx("size-1.5 shrink-0 rounded-full", node.online ? "bg-green" : "bg-subtle/45")}
													title={node.online ? "Online" : "Offline"}
												/>
												<span className="min-w-0 truncate font-medium text-ink">{node.name}</span>
												{!node.online && <span className="shrink-0 text-[11px] text-subtle">offline</span>}
											</div>

											<div className="min-w-0">
												<input
													type="url"
													value={overrides[node.nodeId] ?? ""}
													disabled={busy}
													onChange={(event) => {
														const next = event.target.value;
														setOverrides((prev) => ({ ...prev, [node.nodeId]: next }));
														setDirty(true);
													}}
													aria-label={`Gateway URL override for ${node.name}`}
													placeholder={baseUrl.trim() ? `Inherit (${baseUrl.trim()})` : "Inherit default URL"}
													spellCheck={false}
													autoComplete="off"
													data-magpie-node-override={node.nodeId}
													className={OVERRIDE_INPUT}
												/>
											</div>

											<div className="text-left text-[11.5px] tnum sm:text-right" data-magpie-node-status={node.nodeId}>
												{node.error ? (
													<span className="text-red" title={node.error}>
														rev #{node.syncedRevision ?? "?"} · {node.error}
													</span>
												) : isSyncedCurrent ? (
													<span className="text-green">
														Synced · rev #{node.syncedRevision}
														{node.modelCount != null ? ` · ${node.modelCount} ${node.modelCount === 1 ? "model" : "models"}` : ""}
													</span>
												) : data.configured ? (
													<span className={node.online ? "text-muted" : "text-subtle"}>
														{node.online ? "Syncing…" : "Pending · syncs on connect"}
													</span>
												) : (
													<span className="text-subtle">—</span>
												)}
											</div>
										</li>
									);
								})}
							</ul>
						</div>
					)}
				</div>

				<div className="mt-4 flex flex-wrap items-center gap-2">
					<button
						type="submit"
						disabled={busy}
						data-magpie-save=""
						className={cx(BUTTON.primary, "h-8 px-3.5 text-[12.5px]")}
					>
						{saveMutation.isPending ? "Encrypting & Syncing…" : "Save & Sync All Nodes"}
					</button>
					{data.configured && (
						<button
							type="button"
							disabled={busy}
							onClick={() => {
								setFormError(null);
								setNotice(null);
								clearMutation.mutate();
							}}
							data-magpie-disconnect=""
							className={cx(BUTTON.quiet, "h-8 px-2.5 text-[12px] text-red hover:bg-red-soft")}
						>
							{clearMutation.isPending ? "Clearing…" : "Clear & Disconnect"}
						</button>
					)}
				</div>
			</form>
		</section>
	);
}
