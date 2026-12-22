import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Lock, Plus, Plug, Server, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { CLOUD_MODELS_KEY } from "../../cloud/useCloudConversations";
import { useApi } from "../../lib/api";
import {
	CLOUD_MCP_MAX_SERVERS,
	CLOUD_PROVIDER_API_PROTOCOLS,
	CloudApiClient,
	type CloudMagpieSettingsResponse,
	type CloudMcpServerInput,
	type CloudMcpSettingsResponse,
	type CloudProviderApiProtocol,
	type CloudProviderConfigInput,
	type CloudProvidersSettingsResponse,
	validateCloudHttpsOrigin,
	validateCloudProviderModelLimits,
} from "../../lib/cloud";
import { invalidateHealthCache, invalidateHealthOnDegradedStatus } from "../../lib/relay";
import { SettingsDisclosure } from "../../nodes/workspace/settingsPrimitives";
import { Icon, UI_ICON_STROKE } from "../icons";
import { Callout, ErrorState, Pill, SkeletonLines, Switch } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui-shadcn/select";

const CLOUD_PROVIDER_API_ITEMS: readonly { value: CloudProviderApiProtocol; label: string }[] = [
	{ value: "openai-completions", label: "OpenAI Completions" },
	{ value: "anthropic-messages", label: "Anthropic Messages" },
	{ value: "google-generative-ai", label: "Google Generative AI" },
];

function normalizeProviderApi(raw: string | undefined): CloudProviderApiProtocol {
	return (CLOUD_PROVIDER_API_PROTOCOLS as readonly string[]).includes(raw ?? "")
		? (raw as CloudProviderApiProtocol)
		: "openai-completions";
}

export const CLOUD_MAGPIE_SETTINGS_KEY = ["settings", "magpie-cloud"] as const;
export const CLOUD_PROVIDERS_SETTINGS_KEY = ["settings", "cloud-providers"] as const;
export const CLOUD_MCP_SETTINGS_KEY = ["settings", "cloud-mcp"] as const;

const LUCIDE = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function useCloudApiClient(): CloudApiClient {
	const api = useApi();
	const queryClient = useQueryClient();
	return useMemo(
		() =>
			new CloudApiClient(api, {
				onDegradedStatus: (err) => {
					invalidateHealthOnDegradedStatus(queryClient, err);
				},
			}),
		[api, queryClient],
	);
}

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Origin-bound Cloud Magpie (`vault:magpie_cloud`)

export interface CloudMagpieSettingsSectionProps {
	onSynced?: () => void;
	onFeedback?: (message: string) => void;
}

export function CloudMagpieSettingsSection({ onSynced, onFeedback }: CloudMagpieSettingsSectionProps) {
	const cloudApi = useCloudApiClient();
	const queryClient = useQueryClient();
	const urlInputId = useId();
	const keyInputId = useId();

	const query = useQuery({
		queryKey: CLOUD_MAGPIE_SETTINGS_KEY,
		queryFn: () => cloudApi.getMagpieCloudSettings(),
		retry: false,
	});

	const [baseUrl, setBaseUrl] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [dirty, setDirty] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [formError, setFormError] = useState<string | null>(null);

	const data = query.data;

	useEffect(() => {
		if (!data || dirty) return;
		setBaseUrl(data.baseUrl ?? "");
		setApiKey("");
	}, [data, dirty]);

	const originChanged = useMemo(() => {
		if (!data?.baseUrl) return true;
		const nextNorm = validateCloudHttpsOrigin(baseUrl);
		const curNorm = validateCloudHttpsOrigin(data.baseUrl);
		if (!nextNorm.ok || !curNorm.ok) return true;
		return nextNorm.origin !== curNorm.origin;
	}, [baseUrl, data?.baseUrl]);

	const keyRequired = !data?.hasApiKey || originChanged;

	const saveMutation = useMutation({
		mutationFn: () =>
			cloudApi.saveMagpieCloudSettings(
				{ baseUrl, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) },
				{ currentBaseUrl: data?.baseUrl ?? null, hasExistingKey: Boolean(data?.hasApiKey) },
			),
		onSuccess: (updated: CloudMagpieSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MAGPIE_SETTINGS_KEY, updated);
			setBaseUrl(updated.baseUrl ?? "");
			setApiKey("");
			setDirty(false);
			setFormError(null);
			const msg = `Saved Cloud Magpie settings (rev #${updated.revision}).`;
			if (onFeedback) {
				setNotice(null);
				onFeedback(msg);
			} else {
				setNotice(msg);
			}
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			onSynced?.();
		},
		onError: (cause: unknown) => {
			setFormError(errorMessage(cause));
		},
	});

	const deleteMutation = useMutation({
		mutationFn: () => cloudApi.deleteMagpieCloudSettings(),
		onSuccess: (updated: CloudMagpieSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MAGPIE_SETTINGS_KEY, updated);
			setBaseUrl("");
			setApiKey("");
			setDirty(false);
			setFormError(null);
			const msg = "Cleared Cloud Magpie credentials.";
			if (onFeedback) {
				setNotice(null);
				onFeedback(msg);
			} else {
				setNotice(msg);
			}
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			onSynced?.();
		},
		onError: (cause: unknown) => {
			setFormError(errorMessage(cause));
		},
	});

	const busy = saveMutation.isPending || deleteMutation.isPending;

	if (query.isPending) {
		return (
			<section className="border-t border-line pt-6" aria-labelledby="cloud-magpie-settings-title" data-cloud-magpie-settings="">
				<h2 id="cloud-magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Cloud Magpie Gateway
				</h2>
				<div className="mt-3">
					<SkeletonLines lines={2} />
				</div>
			</section>
		);
	}

	if (query.isError || !data) {
		return (
			<section className="border-t border-line pt-6" aria-labelledby="cloud-magpie-settings-title" data-cloud-magpie-settings="">
				<h2 id="cloud-magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Cloud Magpie Gateway
				</h2>
				<div className="mt-3">
					<ErrorState error={query.error} onRetry={() => void query.refetch()} />
				</div>
			</section>
		);
	}

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const validated = validateCloudHttpsOrigin(baseUrl);
		if (!validated.ok) {
			setFormError(validated.error);
			return;
		}
		if (keyRequired && !apiKey.trim()) {
			setFormError("API key is required when configuring Cloud Magpie or changing its Base URL.");
			return;
		}
		setFormError(null);
		saveMutation.mutate();
	};

	return (
		<section className="border-t border-line pt-6" aria-labelledby="cloud-magpie-settings-title" data-cloud-magpie-settings="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<Cloud size={14} {...LUCIDE} className="text-muted" />
					<h2 id="cloud-magpie-settings-title" className="text-[14px] font-semibold text-ink">
						Cloud Magpie Gateway
					</h2>
					{!data.vaultConfigured ? (
						<Pill tone="yellow">Vault key not set</Pill>
					) : data.configured ? (
						<Pill tone="green">Configured · rev #{data.revision}</Pill>
					) : (
						<Pill tone="neutral">Not configured</Pill>
					)}
				</div>
				<button
					type="button"
					disabled={query.isFetching || busy}
					onClick={() => void query.refetch()}
					title="Refresh Cloud Magpie settings"
					aria-label="Refresh Cloud Magpie settings"
					className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
				>
					<Icon name="refresh" size={13} />
				</button>
			</div>

			<p className="mt-1 text-[12px] text-muted">
				Dedicated origin-bound credential (<code className="code-chip">vault:magpie_cloud</code>) for Cloud Conversations.{" "}
				<strong className="font-medium text-ink">Zero fallback to node Magpie settings</strong> — Cloud Conversations never read your fleet node Magpie gateway.
			</p>

			{!data.vaultConfigured && (
				<div className="mt-3">
					<Callout tone="yellow" title="PIKA_VAULT_KEY is required for Cloud Magpie">
						<p className="text-[12px]">
							Cloud Magpie credentials must be encrypted with <code className="code-chip">PIKA_VAULT_KEY</code> and require a public HTTPS origin plus API key.
						</p>
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-3" role="status" data-cloud-magpie-notice="">
					<Callout title={notice} />
				</div>
			)}

			{formError && (
				<div className="mt-3" role="alert" data-cloud-magpie-error="">
					<Callout tone="red">{formError}</Callout>
				</div>
			)}

			<form onSubmit={handleSubmit} noValidate className="mt-3 border-t border-line" data-cloud-magpie-form="">
				<div className="grid gap-3 border-b border-line py-3.5 sm:grid-cols-2">
					<div className="min-w-0">
						<label htmlFor={urlInputId} className="mb-1 block text-[12px] font-medium text-ink">
							Cloud Magpie Gateway URL
						</label>
						<Input
							id={urlInputId}
							type="url"
							value={baseUrl}
							disabled={busy}
							onChange={(event) => {
								setBaseUrl(event.target.value);
								setDirty(true);
								setFormError(null);
							}}
							placeholder="https://magpie.example.com"
							spellCheck={false}
							autoComplete="off"
							data-cloud-magpie-base-url=""
						/>
						<p className="mt-1 text-[11px] text-subtle">
							Public <code className="font-mono">https://</code> origin only (no HTTP, localhost, or IP literals).
						</p>
					</div>

					<div className="min-w-0">
						<label htmlFor={keyInputId} className="mb-1 block text-[12px] font-medium text-ink">
							Cloud Magpie API Key
						</label>
						<Input
							id={keyInputId}
							type="password"
							value={apiKey}
							disabled={busy}
							onChange={(event) => {
								setApiKey(event.target.value);
								setDirty(true);
								setFormError(null);
							}}
							placeholder={
								data.hasApiKey && !originChanged
									? `Saved (${data.keyHint ?? "••••"}) — leave blank to keep`
									: "Required when configuring or changing Base URL"
							}
							spellCheck={false}
							autoComplete="new-password"
							data-cloud-magpie-api-key=""
						/>
						<p className="mt-1 text-[11px] text-subtle">
							{originChanged && data.hasApiKey
								? "Base URL origin changed — enter a non-empty API key bound to the new origin."
								: data.hasApiKey
									? `Saved (${data.keyHint ?? "••••"}) · origin-bound & write-only.`
									: "Required non-empty API key, encrypted at rest with AES-256-GCM."}
						</p>
					</div>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2.5">
					<span className="inline-flex items-center gap-1.5 text-[11px] text-subtle">
						<Lock size={12} {...LUCIDE} />
						<span>Origin-bound secret · zero fallback to node Magpie</span>
					</span>
					<div className="flex items-center gap-2">
						{data.configured && (
							<Button
								type="button"
								variant="ghost"
								disabled={busy}
								onClick={() => {
									setFormError(null);
									setNotice(null);
									deleteMutation.mutate();
								}}
								data-cloud-magpie-delete=""
								className="text-red hover:bg-red-soft hover:text-red"
							>
								<Trash2 size={13} {...LUCIDE} />
								<span>{deleteMutation.isPending ? "Clearing…" : "Clear"}</span>
							</Button>
						)}
						<Button type="submit" variant={dirty ? "default" : "outline"} disabled={busy || !data.vaultConfigured} data-cloud-magpie-save="">
							{saveMutation.isPending ? "Saving…" : "Save Cloud Magpie"}
						</Button>
					</div>
				</div>
			</form>
		</section>
	);
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Stage 4 Direct Cloud Providers (`vault:cloud_providers`)

interface EditableCloudProvider {
	localKey: string;
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKey: string;
	enabled: boolean;
	contextWindowText: string;
	maxTokensText: string;
	originalBaseUrl: string | null;
	hasApiKey: boolean;
	keyHint: string | null;
}

function parseOptionalPositiveInt(raw: string): { ok: true; value: number | undefined } | { ok: false } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: true, value: undefined };
	if (!/^\d+$/.test(trimmed)) return { ok: false };
	const num = Number(trimmed);
	return Number.isSafeInteger(num) ? { ok: true, value: num } : { ok: false };
}

export function CloudProvidersSettingsSection({ onSynced, onFeedback }: CloudMagpieSettingsSectionProps) {
	const cloudApi = useCloudApiClient();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState<EditableCloudProvider[]>([]);
	const [dirty, setDirty] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const query = useQuery({
		queryKey: CLOUD_PROVIDERS_SETTINGS_KEY,
		queryFn: () => cloudApi.getCloudProvidersSettings(),
		retry: false,
	});

	const data = query.data;

	useEffect(() => {
		if (!data || dirty) return;
		const mapped: EditableCloudProvider[] = (data.providers ?? []).map((p) => ({
			localKey: `srv:${p.id}`,
			id: p.id,
			name: p.name ?? p.id,
			api: normalizeProviderApi(p.api),
			baseUrl: p.baseUrl,
			apiKey: "",
			enabled: p.enabled,
			contextWindowText: p.contextWindow != null ? String(p.contextWindow) : "",
			maxTokensText: p.maxTokens != null ? String(p.maxTokens) : "",
			originalBaseUrl: p.baseUrl,
			hasApiKey: p.hasApiKey,
			keyHint: p.keyHint,
		}));
		setRows(mapped);
		if (mapped.length > 0) setOpen(true);
	}, [data, dirty]);

	const saveMutation = useMutation({
		mutationFn: (providers: CloudProviderConfigInput[]) => cloudApi.saveCloudProvidersSettings({ providers }),
		onSuccess: (updated: CloudProvidersSettingsResponse) => {
			queryClient.setQueryData(CLOUD_PROVIDERS_SETTINGS_KEY, updated);
			setDirty(false);
			setFormError(null);
			const msg = `Saved ${updated.providers.length} direct cloud ${updated.providers.length === 1 ? "provider" : "providers"}.`;
			if (onFeedback) {
				setNotice(null);
				onFeedback(msg);
			} else {
				setNotice(msg);
			}
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			onSynced?.();
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const clearMutation = useMutation({
		mutationFn: () => cloudApi.deleteCloudProvidersSettings(),
		onSuccess: (updated: CloudProvidersSettingsResponse) => {
			queryClient.setQueryData(CLOUD_PROVIDERS_SETTINGS_KEY, updated);
			setRows([]);
			setDirty(false);
			setFormError(null);
			onFeedback?.("Cleared direct cloud providers.");
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			onSynced?.();
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const busy = saveMutation.isPending || clearMutation.isPending;

	const addProvider = () => {
		setOpen(true);
		setDirty(true);
		setFormError(null);
		setRows((prev) => [
			...prev,
			{
				localKey: `new:${Date.now()}:${prev.length}`,
				id: "",
				name: "",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				enabled: true,
				contextWindowText: "",
				maxTokensText: "",
				originalBaseUrl: null,
				hasApiKey: false,
				keyHint: null,
			},
		]);
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const seenIds = new Set<string>();
		const payload: CloudProviderConfigInput[] = [];
		for (const row of rows) {
			const id = row.id.trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
				setFormError(`Provider ID "${row.id || "(empty)"}" must match lowercase alphanumeric slug format.`);
				return;
			}
			if (seenIds.has(id)) {
				setFormError(`Duplicate provider ID "${id}".`);
				return;
			}
			seenIds.add(id);
			const validated = validateCloudHttpsOrigin(row.baseUrl, { allowPath: true });
			if (!validated.ok) {
				setFormError(`${row.name || id}: ${validated.error}`);
				return;
			}
			const prevNorm = row.originalBaseUrl ? validateCloudHttpsOrigin(row.originalBaseUrl, { allowPath: true }) : null;
			const originChanged = !prevNorm || !prevNorm.ok || prevNorm.origin !== validated.origin;
			const trimmedKey = row.apiKey.trim();
			if ((!row.hasApiKey || originChanged) && !trimmedKey) {
				setFormError(`${row.name || id}: API key is required when adding a provider or changing its Base URL origin.`);
				return;
			}
			const parsedCw = parseOptionalPositiveInt(row.contextWindowText);
			if (!parsedCw.ok) {
				setFormError(`${row.name || id}: Context window must be a whole number of tokens.`);
				return;
			}
			const parsedMt = parseOptionalPositiveInt(row.maxTokensText);
			if (!parsedMt.ok) {
				setFormError(`${row.name || id}: Max output tokens must be a whole number of tokens.`);
				return;
			}
			const limitErr = validateCloudProviderModelLimits(parsedCw.value, parsedMt.value);
			if (limitErr) {
				setFormError(`${row.name || id}: ${limitErr}`);
				return;
			}
			payload.push({
				id,
				...(row.name.trim() ? { name: row.name.trim() } : {}),
				...(row.api.trim() ? { api: row.api.trim() } : {}),
				baseUrl: validated.normalized,
				...(trimmedKey ? { apiKey: trimmedKey } : {}),
				enabled: row.enabled,
				...(parsedCw.value !== undefined ? { contextWindow: parsedCw.value } : {}),
				...(parsedMt.value !== undefined ? { maxTokens: parsedMt.value } : {}),
			});
		}
		setFormError(null);
		saveMutation.mutate(payload);
	};

	if (query.isError) return null;

	return (
		<section className="border-t border-line pt-5" aria-labelledby="cloud-providers-title" data-cloud-providers-settings="">
			<SettingsDisclosure
				open={open}
				onToggle={() => setOpen((v) => !v)}
				iconSize={14}
				title={
					<h2 id="cloud-providers-title" className="flex items-center gap-2 text-[14px] font-semibold text-ink">
						<Server size={14} {...LUCIDE} className="text-muted" />
						<span>Direct Cloud Providers</span>
					</h2>
				}
				titleClassName=""
				subtitle="Optional direct HTTPS model providers stored in vault:cloud_providers for Cloud Conversations."
				badge={<Pill tone="neutral">{rows.length}</Pill>}
				buttonClassName="gap-3"
				buttonAttrs={{ "data-cloud-providers-toggle": "" }}
				panelClassName="mt-3 pl-5"
			>
				{query.isPending ? (
					<SkeletonLines lines={2} />
				) : (
					<form onSubmit={handleSave} noValidate className="space-y-3" data-cloud-providers-form="">
						{notice && (
							<div role="status">
								<Callout title={notice} />
							</div>
						)}
						{formError && (
							<div role="alert" data-cloud-providers-error="">
								<Callout tone="red">{formError}</Callout>
							</div>
						)}

						{rows.length === 0 ? (
							<p className="text-[12px] text-muted">No direct cloud providers configured. Cloud Magpie is used by default.</p>
						) : (
							<div className="space-y-3">
								{rows.map((row, idx) => (
									<div
										key={row.localKey}
										data-cloud-provider-row={row.id || idx}
										className="space-y-2 rounded-[6px] border border-line bg-soft/40 p-3"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex items-center gap-2">
												<Switch
													checked={row.enabled}
													aria-label={`Enable ${row.name || row.id || "provider"}`}
													onCheckedChange={(checked) => {
														setDirty(true);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, enabled: checked } : r)));
													}}
												/>
												<span className="text-[12px] font-medium text-ink">{row.name || row.id || "New provider"}</span>
											</div>
											<button
												type="button"
												onClick={() => {
													setDirty(true);
													setRows((prev) => prev.filter((_, i) => i !== idx));
												}}
												aria-label={`Remove provider ${row.name || row.id || idx}`}
												className="inline-flex size-6 items-center justify-center rounded-[4px] text-subtle hover:bg-red-soft hover:text-red"
											>
												<Trash2 size={13} {...LUCIDE} />
											</button>
										</div>

										<div className="grid gap-2 sm:grid-cols-2">
											<Input
												value={row.id}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, id: e.target.value } : r)));
												}}
												placeholder="Provider ID (e.g. anthropic)"
												aria-label={`Provider ID ${idx + 1}`}
												spellCheck={false}
												data-cloud-provider-id={idx}
											/>
											<Input
												value={row.name}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)));
												}}
												placeholder="Display name (e.g. Anthropic Direct)"
												aria-label={`Provider name ${idx + 1}`}
											/>
											<Input
												type="url"
												value={row.baseUrl}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, baseUrl: e.target.value } : r)));
												}}
												placeholder="https://api.openai.com/v1 or https://api.anthropic.com"
												aria-label={`Provider Base URL ${idx + 1}`}
												spellCheck={false}
												data-cloud-provider-url={idx}
											/>
											<Input
												type="password"
												value={row.apiKey}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, apiKey: e.target.value } : r)));
												}}
												placeholder={row.hasApiKey ? `Saved (${row.keyHint ?? "••••"}) — leave blank to keep` : "API Key (required)"}
												aria-label={`Provider API Key ${idx + 1}`}
												autoComplete="new-password"
												data-cloud-provider-key={idx}
											/>
										</div>

										<div className="flex flex-wrap items-center gap-2">
											<span className="text-[11px] font-medium text-muted">API Protocol</span>
											<Select
												items={CLOUD_PROVIDER_API_ITEMS}
												value={normalizeProviderApi(row.api)}
												disabled={busy}
												onValueChange={(next) => {
													if (!next) return;
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, api: next } : r)));
												}}
											>
												<SelectTrigger
													size="sm"
													aria-label={`API Protocol ${idx + 1}`}
													data-cloud-provider-api={idx}
													className="w-auto min-w-[180px]"
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{CLOUD_PROVIDER_API_ITEMS.map((opt) => (
														<SelectItem key={opt.value} value={opt.value} data-cloud-provider-api-option={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</div>

										<div className="grid gap-2 sm:grid-cols-2">
											<Input
												type="number"
												inputMode="numeric"
												min={4096}
												max={10000000}
												step={1}
												value={row.contextWindowText}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setFormError(null);
													setRows((prev) =>
														prev.map((r, i) => (i === idx ? { ...r, contextWindowText: e.target.value } : r)),
													);
												}}
												placeholder="Context window (optional, e.g. 32768)"
												aria-label={`Provider context window ${idx + 1}`}
												data-cloud-provider-context-window={idx}
											/>
											<Input
												type="number"
												inputMode="numeric"
												min={256}
												max={1000000}
												step={1}
												value={row.maxTokensText}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setFormError(null);
													setRows((prev) =>
														prev.map((r, i) => (i === idx ? { ...r, maxTokensText: e.target.value } : r)),
													);
												}}
												placeholder="Max output tokens (optional, e.g. 8192)"
												aria-label={`Provider max output tokens ${idx + 1}`}
												data-cloud-provider-max-tokens={idx}
											/>
										</div>
									</div>
								))}
							</div>
						)}

						<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
							<Button type="button" variant="outline" size="sm" disabled={busy} onClick={addProvider} data-cloud-provider-add="">
								<Plus size={12} {...LUCIDE} />
								<span>Add provider</span>
							</Button>
							<div className="flex items-center gap-2">
								{(data?.providers.length ?? 0) > 0 && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={busy}
										onClick={() => clearMutation.mutate()}
										className="text-red hover:bg-red-soft hover:text-red"
									>
										Clear all
									</Button>
								)}
								<Button type="submit" size="sm" variant={dirty ? "default" : "outline"} disabled={busy || !data?.vaultConfigured} data-cloud-providers-save="">
									{saveMutation.isPending ? "Saving…" : "Save providers"}
								</Button>
							</div>
						</div>
					</form>
				)}
			</SettingsDisclosure>
		</section>
	);
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Stage 4 Remote Cloud MCP Servers (`vault:cloud_mcp`)

interface EditableCloudMcpServer {
	localKey: string;
	id: string;
	name: string;
	url: string;
	authToken: string;
	clearAuthToken: boolean;
	enabled: boolean;
	allowedToolsText: string;
	originalUrl: string | null;
	hasAuthToken: boolean;
	tokenHint: string | null;
}

export function CloudMcpSettingsSection({ onFeedback }: { onFeedback?: (message: string) => void }) {
	const cloudApi = useCloudApiClient();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState<EditableCloudMcpServer[]>([]);
	const [dirty, setDirty] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const query = useQuery({
		queryKey: CLOUD_MCP_SETTINGS_KEY,
		queryFn: () => cloudApi.getCloudMcpSettings(),
		retry: false,
	});

	const data = query.data;

	useEffect(() => {
		if (!data || dirty) return;
		const mapped: EditableCloudMcpServer[] = (data.servers ?? []).map((s) => ({
			localKey: `mcp:${s.id}`,
			id: s.id,
			name: s.name,
			url: s.url,
			authToken: "",
			clearAuthToken: false,
			enabled: s.enabled,
			allowedToolsText: (s.allowedTools ?? []).join(", "),
			originalUrl: s.url,
			hasAuthToken: s.hasAuthToken,
			tokenHint: s.tokenHint,
		}));
		setRows(mapped);
		if (mapped.length > 0) setOpen(true);
	}, [data, dirty]);

	const saveMutation = useMutation({
		mutationFn: (servers: CloudMcpServerInput[]) => cloudApi.saveCloudMcpSettings({ servers }),
		onSuccess: (updated: CloudMcpSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MCP_SETTINGS_KEY, updated);
			setDirty(false);
			setFormError(null);
			const msg = `Saved ${updated.servers.length} remote Cloud MCP ${updated.servers.length === 1 ? "server" : "servers"}.`;
			if (onFeedback) {
				setNotice(null);
				onFeedback(msg);
			} else {
				setNotice(msg);
			}
			void invalidateHealthCache(queryClient);
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const clearMutation = useMutation({
		mutationFn: () => cloudApi.deleteCloudMcpSettings(),
		onSuccess: (updated: CloudMcpSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MCP_SETTINGS_KEY, updated);
			setRows([]);
			setDirty(false);
			setFormError(null);
			onFeedback?.("Cleared remote Cloud MCP servers.");
			void invalidateHealthCache(queryClient);
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const busy = saveMutation.isPending || clearMutation.isPending;

	const addServer = () => {
		if (rows.length >= CLOUD_MCP_MAX_SERVERS) {
			setFormError(`At most ${CLOUD_MCP_MAX_SERVERS} remote Cloud MCP servers are allowed.`);
			return;
		}
		setOpen(true);
		setDirty(true);
		setFormError(null);
		setRows((prev) => [
			...prev,
			{
				localKey: `new-mcp:${Date.now()}:${prev.length}`,
				id: "",
				name: "",
				url: "",
				authToken: "",
				clearAuthToken: false,
				enabled: true,
				allowedToolsText: "",
				originalUrl: null,
				hasAuthToken: false,
				tokenHint: null,
			},
		]);
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const seenIds = new Set<string>();
		const payload: CloudMcpServerInput[] = [];
		for (const row of rows) {
			const id = row.id.trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
				setFormError(`MCP server ID "${row.id || "(empty)"}" must match lowercase alphanumeric slug format.`);
				return;
			}
			if (seenIds.has(id)) {
				setFormError(`Duplicate MCP server ID "${id}".`);
				return;
			}
			seenIds.add(id);
			const validated = validateCloudHttpsOrigin(row.url, { allowPath: true, allowQuery: true });
			if (!validated.ok) {
				setFormError(`${row.name || id}: ${validated.error}`);
				return;
			}
			const prevNorm = row.originalUrl ? validateCloudHttpsOrigin(row.originalUrl, { allowPath: true, allowQuery: true }) : null;
			const originChanged = !prevNorm || !prevNorm.ok || prevNorm.origin !== validated.origin;
			const trimmedToken = row.authToken.trim();
			if (row.hasAuthToken && originChanged && !row.clearAuthToken && !trimmedToken) {
				setFormError(`${row.name || id}: MCP URL origin changed — enter a new auth token or clear the saved token.`);
				return;
			}
			const allowedTools = row.allowedToolsText
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			payload.push({
				id,
				name: row.name.trim() || id,
				url: validated.normalized,
				...(row.clearAuthToken ? { clearAuthToken: true } : trimmedToken ? { authToken: trimmedToken } : {}),
				enabled: row.enabled,
				...(allowedTools.length > 0 ? { allowedTools } : {}),
			});
		}
		setFormError(null);
		saveMutation.mutate(payload);
	};

	if (query.isError) return null;

	return (
		<section className="border-t border-line pt-5" aria-labelledby="cloud-mcp-title" data-cloud-mcp-settings="">
			<SettingsDisclosure
				open={open}
				onToggle={() => setOpen((v) => !v)}
				iconSize={14}
				title={
					<h2 id="cloud-mcp-title" className="flex items-center gap-2 text-[14px] font-semibold text-ink">
						<Plug size={14} {...LUCIDE} className="text-muted" />
						<span>Remote Cloud MCP Servers</span>
					</h2>
				}
				titleClassName=""
				subtitle={`Owner-allowlisted remote HTTPS Streamable HTTP MCP servers (up to ${CLOUD_MCP_MAX_SERVERS}, stored in vault:cloud_mcp).`}
				badge={<Pill tone="neutral">{rows.length}</Pill>}
				buttonClassName="gap-3"
				buttonAttrs={{ "data-cloud-mcp-toggle": "" }}
				panelClassName="mt-3 pl-5"
			>
				{query.isPending ? (
					<SkeletonLines lines={2} />
				) : (
					<form onSubmit={handleSave} noValidate className="space-y-3" data-cloud-mcp-form="">
						<p className="flex items-center gap-1.5 text-[12px] text-muted">
							<ShieldAlert size={13} {...LUCIDE} className="shrink-0 text-subtle" />
							<span>
								Invoking a Cloud MCP server irreversibly locks that conversation to <strong className="font-medium text-ink">external_tools</strong> (disabling Memory).
							</span>
						</p>

						{notice && (
							<div role="status">
								<Callout title={notice} />
							</div>
						)}
						{formError && (
							<div role="alert" data-cloud-mcp-error="">
								<Callout tone="red">{formError}</Callout>
							</div>
						)}

						{rows.length === 0 ? (
							<p className="text-[12px] text-muted">No remote Cloud MCP servers allowlisted yet.</p>
						) : (
							<div className="space-y-3">
								{rows.map((row, idx) => (
									<div
										key={row.localKey}
										data-cloud-mcp-row={row.id || idx}
										className="space-y-2 rounded-[6px] border border-line bg-soft/40 p-3"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex items-center gap-2">
												<Switch
													checked={row.enabled}
													aria-label={`Enable MCP server ${row.name || row.id || idx + 1}`}
													onCheckedChange={(checked) => {
														setDirty(true);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, enabled: checked } : r)));
													}}
												/>
												<span className="text-[12px] font-medium text-ink">{row.name || row.id || "New MCP server"}</span>
											</div>
											<button
												type="button"
												onClick={() => {
													setDirty(true);
													setRows((prev) => prev.filter((_, i) => i !== idx));
												}}
												aria-label={`Remove MCP server ${row.name || row.id || idx}`}
												className="inline-flex size-6 items-center justify-center rounded-[4px] text-subtle hover:bg-red-soft hover:text-red"
											>
												<Trash2 size={13} {...LUCIDE} />
											</button>
										</div>

										<div className="grid gap-2 sm:grid-cols-2">
											<Input
												value={row.id}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, id: e.target.value } : r)));
												}}
												placeholder="Server ID (e.g. linear)"
												aria-label={`MCP Server ID ${idx + 1}`}
												spellCheck={false}
												data-cloud-mcp-id={idx}
											/>
											<Input
												value={row.name}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)));
												}}
												placeholder="Display name (e.g. Linear MCP)"
												aria-label={`MCP Server name ${idx + 1}`}
											/>
											<Input
												type="url"
												value={row.url}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, url: e.target.value } : r)));
												}}
												placeholder="https://mcp.example.com/v1"
												aria-label={`MCP Server URL ${idx + 1}`}
												spellCheck={false}
												data-cloud-mcp-url={idx}
											/>
											<Input
												type="password"
												value={row.authToken}
												disabled={busy || row.clearAuthToken}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, authToken: e.target.value } : r)));
												}}
												placeholder={
													row.clearAuthToken
														? "Saved token will be removed"
														: row.hasAuthToken
															? `Saved (${row.tokenHint ?? "••••"}) — leave blank to keep`
															: "Optional Bearer token"
												}
												aria-label={`MCP Server Auth Token ${idx + 1}`}
												autoComplete="new-password"
												data-cloud-mcp-token={idx}
											/>
										</div>

										<div className="flex flex-wrap items-center gap-2">
											<Input
												value={row.allowedToolsText}
												disabled={busy}
												onChange={(e) => {
													setDirty(true);
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, allowedToolsText: e.target.value } : r)));
												}}
												placeholder="Optional allowed tools (comma-separated, blank = all server tools)"
												aria-label={`MCP Server allowed tools ${idx + 1}`}
												className="flex-1 text-[12px]"
											/>
											{row.hasAuthToken && (
												<Button
													type="button"
													size="sm"
													variant="ghost"
													onClick={() => {
														setDirty(true);
														setRows((prev) =>
															prev.map((r, i) => (i === idx ? { ...r, clearAuthToken: !r.clearAuthToken, authToken: "" } : r)),
														);
													}}
												>
													{row.clearAuthToken ? "Keep token" : "Clear token"}
												</Button>
											)}
										</div>
									</div>
								))}
							</div>
						)}

						<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={busy || rows.length >= CLOUD_MCP_MAX_SERVERS}
								onClick={addServer}
								data-cloud-mcp-add=""
							>
								<Plus size={12} {...LUCIDE} />
								<span>Add MCP server</span>
							</Button>
							<div className="flex items-center gap-2">
								{(data?.servers.length ?? 0) > 0 && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										disabled={busy}
										onClick={() => clearMutation.mutate()}
										className="text-red hover:bg-red-soft hover:text-red"
									>
										Clear all
									</Button>
								)}
								<Button type="submit" size="sm" variant={dirty ? "default" : "outline"} disabled={busy || !data?.vaultConfigured} data-cloud-mcp-save="">
									{saveMutation.isPending ? "Saving…" : "Save MCP servers"}
								</Button>
							</div>
						</div>
					</form>
				)}
			</SettingsDisclosure>
		</section>
	);
}
