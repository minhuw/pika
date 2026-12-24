import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Lock, Plus, Plug, Server, ShieldAlert, Trash2, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { CLOUD_MODELS_KEY, CLOUD_QUOTA_KEY } from "../../cloud/useCloudConversations";
import { useApi } from "../../lib/api";
import {
	CLOUD_MCP_MAX_SERVERS,
	CloudApiClient,
	type CloudMagpieSettingsResponse,
	type CloudMcpServerInput,
	type CloudMcpServerView,
	type CloudMcpSettingsResponse,
	type CloudProviderApiProtocol,
	type CloudProviderConfigInput,
	type CloudProviderConfigView,
	type CloudProvidersSettingsResponse,
	validateCloudHttpsOrigin,
	validateCloudProviderModelLimits,
} from "../../lib/cloud";
import { invalidateHealthCache, invalidateHealthOnDegradedStatus } from "../../lib/relay";
import { SettingsDisclosure } from "../../nodes/workspace/settingsPrimitives";
import { Icon, UI_ICON_STROKE } from "../icons";
import { Callout, cx, ErrorState, Pill, SkeletonLines, Switch } from "../ui";
import { Button } from "../ui-shadcn/button";
import { Input } from "../ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui-shadcn/select";

export const CLOUD_PROVIDER_API_ITEMS: readonly { value: CloudProviderApiProtocol; label: string }[] = [
	{ value: "openai-completions", label: "OpenAI Completions" },
	{ value: "openai-responses", label: "OpenAI Responses" },
	{ value: "anthropic-messages", label: "Anthropic Messages" },
	{ value: "google-generative-ai", label: "Google Generative AI" },
];

/**
 * Normalizes a Cloud provider API protocol without silently downgrading supported or custom server values
 * (e.g. `openai-responses` is preserved verbatim and never rewritten to `openai-completions`).
 */
export function normalizeCloudProviderApi(raw: string | undefined): string {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : "openai-completions";
}

function cloneCustomHeaders(raw: Record<string, string> | undefined | null): Record<string, string> {
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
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
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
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
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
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

export interface EditableCloudProvider {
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
	originalHeaders: Record<string, string>;
	headersCleared: boolean;
	confirmHeadersForNewOrigin: boolean;
}

export function mapCloudProviderToEditable(p: CloudProviderConfigView): EditableCloudProvider {
	return {
		localKey: `srv:${p.id}`,
		id: p.id,
		name: p.name ?? p.id,
		api: normalizeCloudProviderApi(p.api),
		baseUrl: p.baseUrl,
		apiKey: "",
		enabled: p.enabled,
		contextWindowText: p.contextWindow != null ? String(p.contextWindow) : "",
		maxTokensText: p.maxTokens != null ? String(p.maxTokens) : "",
		originalBaseUrl: p.baseUrl,
		hasApiKey: p.hasApiKey,
		keyHint: p.keyHint,
		originalHeaders: cloneCustomHeaders(p.headers),
		headersCleared: false,
		confirmHeadersForNewOrigin: false,
	};
}

export function serializeCloudProvidersForSave(
	rows: readonly EditableCloudProvider[],
): { ok: true; payload: CloudProviderConfigInput[] } | { ok: false; error: string } {
	const seenIds = new Set<string>();
	const payload: CloudProviderConfigInput[] = [];
	for (const row of rows) {
		const id = row.id.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
			return { ok: false, error: `Provider ID "${row.id || "(empty)"}" must match lowercase alphanumeric slug format.` };
		}
		if (seenIds.has(id)) {
			return { ok: false, error: `Duplicate provider ID "${id}".` };
		}
		seenIds.add(id);
		const validated = validateCloudHttpsOrigin(row.baseUrl, { allowPath: true });
		if (!validated.ok) {
			return { ok: false, error: `${row.name || id}: ${validated.error}` };
		}
		const prevNorm = row.originalBaseUrl ? validateCloudHttpsOrigin(row.originalBaseUrl, { allowPath: true }) : null;
		const originChanged = !prevNorm || !prevNorm.ok || prevNorm.origin !== validated.origin;
		const trimmedKey = row.apiKey.trim();
		if ((!row.hasApiKey || originChanged) && !trimmedKey) {
			return {
				ok: false,
				error: `${row.name || id}: API key is required when adding a provider or changing its Base URL origin.`,
			};
		}
		const headerKeys = Object.keys(row.originalHeaders);
		let headersToSend: Record<string, string> | undefined;
		if (headerKeys.length > 0 && !row.headersCleared) {
			if (originChanged && !row.confirmHeadersForNewOrigin) {
				return {
					ok: false,
					error: `${row.name || id}: Base URL origin changed — clear custom headers (${headerKeys.join(", ")}) or confirm keeping them for the new origin.`,
				};
			}
			headersToSend = { ...row.originalHeaders };
		}
		const parsedCw = parseOptionalPositiveInt(row.contextWindowText);
		if (!parsedCw.ok) {
			return { ok: false, error: `${row.name || id}: Context window must be a whole number of tokens.` };
		}
		const parsedMt = parseOptionalPositiveInt(row.maxTokensText);
		if (!parsedMt.ok) {
			return { ok: false, error: `${row.name || id}: Max output tokens must be a whole number of tokens.` };
		}
		const limitErr = validateCloudProviderModelLimits(parsedCw.value, parsedMt.value);
		if (limitErr) {
			return { ok: false, error: `${row.name || id}: ${limitErr}` };
		}
		const normalizedApi = normalizeCloudProviderApi(row.api);
		payload.push({
			id,
			...(row.name.trim() ? { name: row.name.trim() } : {}),
			api: normalizedApi,
			baseUrl: validated.normalized,
			...(trimmedKey ? { apiKey: trimmedKey } : {}),
			enabled: row.enabled,
			...(headersToSend ? { headers: headersToSend } : {}),
			...(parsedCw.value !== undefined ? { contextWindow: parsedCw.value } : {}),
			...(parsedMt.value !== undefined ? { maxTokens: parsedMt.value } : {}),
		});
	}
	return { ok: true, payload };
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
		const mapped: EditableCloudProvider[] = (data.providers ?? []).map(mapCloudProviderToEditable);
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
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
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
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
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
				originalHeaders: {},
				headersCleared: false,
				confirmHeadersForNewOrigin: false,
			},
		]);
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const serialized = serializeCloudProvidersForSave(rows);
		if (!serialized.ok) {
			setFormError(serialized.error);
			return;
		}
		setFormError(null);
		saveMutation.mutate(serialized.payload);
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
								{rows.map((row, idx) => {
									const rowApi = normalizeCloudProviderApi(row.api);
									const rowApiItems = CLOUD_PROVIDER_API_ITEMS.some((opt) => opt.value === rowApi)
										? CLOUD_PROVIDER_API_ITEMS
										: [...CLOUD_PROVIDER_API_ITEMS, { value: rowApi, label: rowApi }];
									const headerKeys = Object.keys(row.originalHeaders);
									const prevNorm = row.originalBaseUrl
										? validateCloudHttpsOrigin(row.originalBaseUrl, { allowPath: true })
										: null;
									const nextNorm = validateCloudHttpsOrigin(row.baseUrl, { allowPath: true });
									const rowOriginChanged = Boolean(prevNorm?.ok && nextNorm.ok && prevNorm.origin !== nextNorm.origin);
									return (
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
													setFormError(null);
													setRows((prev) =>
														prev.map((r, i) =>
															i === idx ? { ...r, baseUrl: e.target.value, confirmHeadersForNewOrigin: false } : r,
														),
													);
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
												items={rowApiItems}
												value={rowApi}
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
													{rowApiItems.map((opt) => (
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

										{headerKeys.length > 0 && (
											<div
												data-cloud-provider-headers-bar={idx}
												className={cx(
													"flex flex-wrap items-center justify-between gap-2 rounded-[4px] border px-2.5 py-1.5 text-[11px]",
													rowOriginChanged && !row.headersCleared
														? "border-yellow/35 bg-yellow-soft/60 text-ink"
														: "border-line bg-page/60 text-muted",
												)}
											>
												{row.headersCleared ? (
													<>
														<span>Custom headers ({headerKeys.join(", ")}) will be cleared on save.</span>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={busy}
															data-cloud-provider-restore-headers={idx}
															onClick={() => {
																setDirty(true);
																setFormError(null);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, headersCleared: false } : r)),
																);
															}}
														>
															Restore headers
														</Button>
													</>
												) : rowOriginChanged ? (
													<>
														<span className="min-w-0 flex-1">
															Base URL origin changed — custom headers ({headerKeys.join(", ")}) require clearing or confirmation.
														</span>
														<div className="flex flex-wrap items-center gap-2">
															<label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-ink">
																<input
																	type="checkbox"
																	checked={row.confirmHeadersForNewOrigin}
																	disabled={busy}
																	data-cloud-provider-confirm-headers={idx}
																	onChange={(e) => {
																		setDirty(true);
																		setFormError(null);
																		setRows((prev) =>
																			prev.map((r, i) =>
																				i === idx ? { ...r, confirmHeadersForNewOrigin: e.target.checked } : r,
																			),
																		);
																	}}
																/>
																<span>Keep for new origin</span>
															</label>
															<Button
																type="button"
																size="sm"
																variant="ghost"
																disabled={busy}
																data-cloud-provider-clear-headers={idx}
																onClick={() => {
																	setDirty(true);
																	setFormError(null);
																	setRows((prev) =>
																		prev.map((r, i) =>
																			i === idx
																				? { ...r, headersCleared: true, confirmHeadersForNewOrigin: false }
																				: r,
																		),
																	);
																}}
															>
																Clear headers
															</Button>
														</div>
													</>
												) : (
													<>
														<span data-cloud-provider-headers-preserved={idx}>
															Preserving {headerKeys.length} custom {headerKeys.length === 1 ? "header" : "headers"} ({headerKeys.join(", ")}) on same origin.
														</span>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={busy}
															data-cloud-provider-clear-headers={idx}
															onClick={() => {
																setDirty(true);
																setFormError(null);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, headersCleared: true } : r)),
																);
															}}
														>
															Clear headers
														</Button>
													</>
												)}
											</div>
										)}
									</div>
									);
								})}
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

export type CloudMcpAllowedToolsMode = "all" | "allowlist";

export interface EditableCloudMcpServer {
	localKey: string;
	id: string;
	name: string;
	url: string;
	authToken: string;
	clearAuthToken: boolean;
	enabled: boolean;
	allowedToolsMode: CloudMcpAllowedToolsMode;
	allowedTools: string[];
	newAllowedTool: string;
	originalAllowedTools: string[] | undefined;
	allowedToolsTouched: boolean;
	originalUrl: string | null;
	hasAuthToken: boolean;
	tokenHint: string | null;
	originalHeaders: Record<string, string>;
	headersCleared: boolean;
	confirmHeadersForNewOrigin: boolean;
}

export function mapCloudMcpServerToEditable(s: CloudMcpServerView): EditableCloudMcpServer {
	const hasExplicitAllowlist = Array.isArray(s.allowedTools);
	return {
		localKey: `mcp:${s.id}`,
		id: s.id,
		name: s.name,
		url: s.url,
		authToken: "",
		clearAuthToken: false,
		enabled: s.enabled,
		allowedToolsMode: hasExplicitAllowlist ? "allowlist" : "all",
		allowedTools: hasExplicitAllowlist ? [...s.allowedTools!] : [],
		newAllowedTool: "",
		originalAllowedTools: hasExplicitAllowlist ? [...s.allowedTools!] : undefined,
		allowedToolsTouched: false,
		originalUrl: s.url,
		hasAuthToken: s.hasAuthToken,
		tokenHint: s.tokenHint,
		originalHeaders: cloneCustomHeaders(s.headers),
		headersCleared: false,
		confirmHeadersForNewOrigin: false,
	};
}

export function serializeCloudMcpServersForSave(
	rows: readonly EditableCloudMcpServer[],
): { ok: true; payload: CloudMcpServerInput[] } | { ok: false; error: string } {
	const seenIds = new Set<string>();
	const payload: CloudMcpServerInput[] = [];
	for (const row of rows) {
		const id = row.id.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
			return { ok: false, error: `MCP server ID "${row.id || "(empty)"}" must match lowercase alphanumeric slug format.` };
		}
		if (seenIds.has(id)) {
			return { ok: false, error: `Duplicate MCP server ID "${id}".` };
		}
		seenIds.add(id);
		const validated = validateCloudHttpsOrigin(row.url, { allowPath: true, allowQuery: true });
		if (!validated.ok) {
			return { ok: false, error: `${row.name || id}: ${validated.error}` };
		}
		const prevNorm = row.originalUrl ? validateCloudHttpsOrigin(row.originalUrl, { allowPath: true, allowQuery: true }) : null;
		const originChanged = !prevNorm || !prevNorm.ok || prevNorm.origin !== validated.origin;
		const trimmedToken = row.authToken.trim();
		if (row.hasAuthToken && originChanged && !row.clearAuthToken && !trimmedToken) {
			return {
				ok: false,
				error: `${row.name || id}: MCP URL origin changed — enter a new auth token or clear the saved token.`,
			};
		}
		const headerKeys = Object.keys(row.originalHeaders);
		let headersToSend: Record<string, string> | undefined;
		if (headerKeys.length > 0 && !row.headersCleared) {
			if (originChanged && !row.confirmHeadersForNewOrigin) {
				return {
					ok: false,
					error: `${row.name || id}: MCP URL origin changed — clear custom headers (${headerKeys.join(", ")}) or confirm keeping them for the new origin.`,
				};
			}
			headersToSend = { ...row.originalHeaders };
		}

		let allowedToolsToSend: string[] | undefined;
		if (!row.allowedToolsTouched) {
			allowedToolsToSend = row.originalAllowedTools !== undefined ? [...row.originalAllowedTools] : undefined;
		} else if (row.allowedToolsMode === "allowlist") {
			const pendingTool = row.newAllowedTool.trim();
			allowedToolsToSend =
				pendingTool && !row.allowedTools.includes(pendingTool)
					? [...row.allowedTools, pendingTool]
					: [...row.allowedTools];
		} else {
			allowedToolsToSend = undefined;
		}

		payload.push({
			id,
			name: row.name.trim() || id,
			url: validated.normalized,
			...(row.clearAuthToken ? { clearAuthToken: true } : trimmedToken ? { authToken: trimmedToken } : {}),
			enabled: row.enabled,
			...(headersToSend ? { headers: headersToSend } : {}),
			...(allowedToolsToSend !== undefined ? { allowedTools: allowedToolsToSend } : {}),
		});
	}
	return { ok: true, payload };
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
		const mapped: EditableCloudMcpServer[] = (data.servers ?? []).map(mapCloudMcpServerToEditable);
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
				allowedToolsMode: "all",
				allowedTools: [],
				newAllowedTool: "",
				originalAllowedTools: undefined,
				allowedToolsTouched: false,
				originalUrl: null,
				hasAuthToken: false,
				tokenHint: null,
				originalHeaders: {},
				headersCleared: false,
				confirmHeadersForNewOrigin: false,
			},
		]);
	};

	const addAllowedTool = (idx: number) => {
		setDirty(true);
		setFormError(null);
		setRows((prev) =>
			prev.map((r, i) => {
				if (i !== idx) return r;
				const trimmed = r.newAllowedTool.trim();
				if (!trimmed) return r;
				const nextTools = r.allowedTools.includes(trimmed) ? r.allowedTools : [...r.allowedTools, trimmed];
				return {
					...r,
					allowedToolsMode: "allowlist",
					allowedTools: nextTools,
					newAllowedTool: "",
					allowedToolsTouched: true,
				};
			}),
		);
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const serialized = serializeCloudMcpServersForSave(rows);
		if (!serialized.ok) {
			setFormError(serialized.error);
			return;
		}
		setFormError(null);
		saveMutation.mutate(serialized.payload);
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
								Enabling Cloud MCP on a conversation immediately and irreversibly locks that conversation to{" "}
								<strong className="font-medium text-ink">external_tools</strong> (disabling Private Memory).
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
								{rows.map((row, idx) => {
									const headerKeys = Object.keys(row.originalHeaders);
									const prevNorm = row.originalUrl
										? validateCloudHttpsOrigin(row.originalUrl, { allowPath: true, allowQuery: true })
										: null;
									const nextNorm = validateCloudHttpsOrigin(row.url, { allowPath: true, allowQuery: true });
									const rowOriginChanged = Boolean(prevNorm?.ok && nextNorm.ok && prevNorm.origin !== nextNorm.origin);
									return (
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
													setFormError(null);
													setRows((prev) =>
														prev.map((r, i) =>
															i === idx ? { ...r, url: e.target.value, confirmHeadersForNewOrigin: false } : r,
														),
													);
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

										<div className="space-y-2 rounded-[4px] border border-line bg-page/50 p-2">
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div
													className="inline-flex items-center rounded-[4px] border border-line bg-soft p-0.5 text-[11px]"
													role="group"
													aria-label={`Tool access policy for MCP server ${idx + 1}`}
													data-cloud-mcp-tools-mode={idx}
												>
													<button
														type="button"
														disabled={busy}
														aria-pressed={row.allowedToolsMode === "all"}
														data-cloud-mcp-tools-mode-all={idx}
														onClick={() => {
															setDirty(true);
															setRows((prev) =>
																prev.map((r, i) =>
																	i === idx ? { ...r, allowedToolsMode: "all", allowedToolsTouched: true } : r,
																),
															);
														}}
														className={cx(
															"h-[22px] rounded-[3px] px-2 transition-colors",
															row.allowedToolsMode === "all"
																? "bg-raised font-medium text-ink"
																: "text-muted hover:text-ink",
														)}
													>
														All server tools
													</button>
													<button
														type="button"
														disabled={busy}
														aria-pressed={row.allowedToolsMode === "allowlist"}
														data-cloud-mcp-tools-mode-allowlist={idx}
														onClick={() => {
															setDirty(true);
															setRows((prev) =>
																prev.map((r, i) =>
																	i === idx ? { ...r, allowedToolsMode: "allowlist", allowedToolsTouched: true } : r,
																),
															);
														}}
														className={cx(
															"h-[22px] rounded-[3px] px-2 transition-colors",
															row.allowedToolsMode === "allowlist"
																? "bg-raised font-medium text-ink"
																: "text-muted hover:text-ink",
														)}
													>
														Allowlist only
													</button>
												</div>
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

											{row.allowedToolsMode === "allowlist" && (
												<div className="space-y-1.5" data-cloud-mcp-allowlist={idx}>
													{row.allowedTools.length === 0 ? (
														<p className="text-[11px] text-yellow" data-cloud-mcp-tools-deny-all={idx}>
															Empty allowlist — denies all tools on this server.
														</p>
													) : (
														<div className="flex flex-wrap gap-1.5">
															{row.allowedTools.map((tool, toolIdx) => (
																<span
																	key={`${tool}-${toolIdx}`}
																	data-cloud-mcp-tool-chip={tool}
																	className="inline-flex items-center gap-1 rounded-[4px] border border-line bg-soft px-1.5 py-0.5 font-mono text-[11px] text-ink"
																>
																	<span>{tool}</span>
																	<button
																		type="button"
																		disabled={busy}
																		aria-label={`Remove allowed tool ${tool}`}
																		data-cloud-mcp-tool-remove={tool}
																		onClick={() => {
																			setDirty(true);
																			setRows((prev) =>
																				prev.map((r, i) =>
																					i === idx
																						? {
																								...r,
																								allowedTools: r.allowedTools.filter((_, ti) => ti !== toolIdx),
																								allowedToolsTouched: true,
																							}
																						: r,
																				),
																			);
																		}}
																		className="inline-flex size-4 items-center justify-center rounded-[3px] text-subtle hover:bg-hover hover:text-ink"
																	>
																		<X size={10} {...LUCIDE} />
																	</button>
																</span>
															))}
														</div>
													)}
													<div className="flex items-center gap-1.5">
														<Input
															value={row.newAllowedTool}
															disabled={busy}
															onChange={(e) => {
																setDirty(true);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, newAllowedTool: e.target.value } : r)),
																);
															}}
															onKeyDown={(e) => {
																if (e.key === "Enter") {
																	e.preventDefault();
																	addAllowedTool(idx);
																}
															}}
															placeholder="Exact tool name (commas preserved literally)"
															aria-label={`Add allowed tool for MCP server ${idx + 1}`}
															className="h-7 flex-1 text-[12px]"
															data-cloud-mcp-tool-input={idx}
														/>
														<Button
															type="button"
															size="sm"
															variant="outline"
															disabled={busy || !row.newAllowedTool.trim()}
															onClick={() => addAllowedTool(idx)}
															data-cloud-mcp-tool-add={idx}
														>
															Add
														</Button>
													</div>
												</div>
											)}
										</div>

										{headerKeys.length > 0 && (
											<div
												data-cloud-mcp-headers-bar={idx}
												className={cx(
													"flex flex-wrap items-center justify-between gap-2 rounded-[4px] border px-2.5 py-1.5 text-[11px]",
													rowOriginChanged && !row.headersCleared
														? "border-yellow/35 bg-yellow-soft/60 text-ink"
														: "border-line bg-page/60 text-muted",
												)}
											>
												{row.headersCleared ? (
													<>
														<span>Custom headers ({headerKeys.join(", ")}) will be cleared on save.</span>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={busy}
															data-cloud-mcp-restore-headers={idx}
															onClick={() => {
																setDirty(true);
																setFormError(null);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, headersCleared: false } : r)),
																);
															}}
														>
															Restore headers
														</Button>
													</>
												) : rowOriginChanged ? (
													<>
														<span className="min-w-0 flex-1">
															MCP URL origin changed — custom headers ({headerKeys.join(", ")}) require clearing or confirmation.
														</span>
														<div className="flex flex-wrap items-center gap-2">
															<label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-ink">
																<input
																	type="checkbox"
																	checked={row.confirmHeadersForNewOrigin}
																	disabled={busy}
																	data-cloud-mcp-confirm-headers={idx}
																	onChange={(e) => {
																		setDirty(true);
																		setFormError(null);
																		setRows((prev) =>
																			prev.map((r, i) =>
																				i === idx ? { ...r, confirmHeadersForNewOrigin: e.target.checked } : r,
																			),
																		);
																	}}
																/>
																<span>Keep for new origin</span>
															</label>
															<Button
																type="button"
																size="sm"
																variant="ghost"
																disabled={busy}
																data-cloud-mcp-clear-headers={idx}
																onClick={() => {
																	setDirty(true);
																	setFormError(null);
																	setRows((prev) =>
																		prev.map((r, i) =>
																			i === idx
																				? { ...r, headersCleared: true, confirmHeadersForNewOrigin: false }
																				: r,
																		),
																	);
																}}
															>
																Clear headers
															</Button>
														</div>
													</>
												) : (
													<>
														<span data-cloud-mcp-headers-preserved={idx}>
															Preserving {headerKeys.length} custom {headerKeys.length === 1 ? "header" : "headers"} ({headerKeys.join(", ")}) on same origin.
														</span>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={busy}
															data-cloud-mcp-clear-headers={idx}
															onClick={() => {
																setDirty(true);
																setFormError(null);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, headersCleared: true } : r)),
																);
															}}
														>
															Clear headers
														</Button>
													</>
												)}
											</div>
										)}
									</div>
									);
								})}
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
