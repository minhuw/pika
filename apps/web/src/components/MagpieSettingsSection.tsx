import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { CLOUD_MODELS_KEY, CLOUD_QUOTA_KEY } from "../cloud/useCloudConversations";
import { type MagpieSettingsResponse, type PutMagpieSettingsRequest, useApi } from "../lib/api";
import { validateCloudHttpsOrigin } from "../lib/cloud";
import { invalidateHealthCache } from "../lib/relay";
import { Icon } from "./icons";
import { CLOUD_MAGPIE_SETTINGS_KEY } from "./settings/CloudSettingsSections";
import { Callout, cx, ErrorState, Pill, SkeletonLines } from "./ui";
import { Button } from "./ui-shadcn/button";
import { FormError, firstFieldError } from "./ui-shadcn/form-field";
import { Input } from "./ui-shadcn/input";

export const MAGPIE_SETTINGS_KEY = ["settings", "magpie"] as const;

const MAX_API_KEY_LEN = 4096;

interface MagpieFormValues {
	baseUrl: string;
	apiKey: string;
	clearApiKey: boolean;
	overrides: Record<string, string>;
}

const EMPTY_MAGPIE_VALUES: MagpieFormValues = {
	baseUrl: "",
	apiKey: "",
	clearApiKey: false,
	overrides: {},
};

function validateOptionalMagpieUrl(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return "Gateway URL must be a valid HTTP(S) URL.";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "Gateway URL must use http:// or https://.";
	}
	if (parsed.username || parsed.password) {
		return "Gateway URL must not embed credentials.";
	}
	if (parsed.search || parsed.hash) {
		return "Gateway URL must not contain query parameters or fragments.";
	}
	if (!parsed.hostname) {
		return "Gateway URL must include a hostname.";
	}
	const path = parsed.pathname.replace(/\/+$/, "");
	if (path && path !== "/v1") {
		return "Gateway URL must be an origin (optionally ending in /v1).";
	}
	return undefined;
}

const optionalMagpieUrlSchema = v.pipe(
	v.string(),
	v.rawCheck(({ dataset, addIssue }) => {
		if (!dataset.typed) return;
		const message = validateOptionalMagpieUrl(dataset.value);
		if (message) addIssue({ message });
	}),
);

const overridesSchema = v.pipe(
	v.record(v.string(), v.string()),
	v.rawCheck(({ dataset, addIssue }) => {
		if (!dataset.typed) return;
		for (const rawUrl of Object.values(dataset.value)) {
			const message = validateOptionalMagpieUrl(rawUrl);
			if (message) {
				addIssue({ message });
				break;
			}
		}
	}),
);

const magpieFormSchema = v.object({
	baseUrl: optionalMagpieUrlSchema,
	apiKey: v.pipe(v.string(), v.trim(), v.maxLength(MAX_API_KEY_LEN, "API key exceeds maximum allowed length.")),
	clearApiKey: v.boolean(),
	overrides: overridesSchema,
});

function buildMagpieDraft(source: MagpieSettingsResponse | undefined): { values: MagpieFormValues; hasAnyOverride: boolean } {
	if (!source) return { values: EMPTY_MAGPIE_VALUES, hasAnyOverride: false };
	const overrides: Record<string, string> = {};
	let hasAnyOverride = false;
	for (const node of source.nodes ?? []) {
		overrides[node.nodeId] = node.overrideBaseUrl ?? "";
		if (node.overrideBaseUrl?.trim()) hasAnyOverride = true;
	}
	for (const [nodeId, entry] of Object.entries(source.nodeOverrides ?? {})) {
		if (entry?.baseUrl) {
			overrides[nodeId] = entry.baseUrl;
			hasAnyOverride = true;
		}
	}
	return {
		values: {
			baseUrl: source.baseUrl ?? "",
			apiKey: "",
			clearApiKey: false,
			overrides,
		},
		hasAnyOverride,
	};
}

export interface MagpieSettingsSectionProps {
	/** Optional callback invoked after saving/clearing Magpie settings so live node & cloud model pickers refresh. */
	onSynced?: () => void;
	/** Optional toast feedback callback. */
	onFeedback?: (message: string) => void;
	/** Pre-expand the per-node URL overrides disclosure (e.g., when jumping from Nodes › <node>). */
	defaultOverridesOpen?: boolean;
	/** Whether Cloud Conversations are enabled on this server (enables Cloud readiness indicators & copy). */
	cloudEnabled?: boolean;
}

function resolveCloudStatus(data: MagpieSettingsResponse): { cloudReady: boolean; cloudIssue: string | null } {
	if (typeof data.cloudReady === "boolean") {
		return { cloudReady: data.cloudReady, cloudIssue: data.cloudIssue ?? null };
	}
	if (!data.configured) return { cloudReady: false, cloudIssue: null };
	if (!data.vaultConfigured) {
		return { cloudReady: false, cloudIssue: "PIKA_VAULT_KEY is not configured on the server." };
	}
	if (!data.baseUrl) {
		return { cloudReady: false, cloudIssue: "Set a default public HTTPS Gateway URL to enable Cloud Conversations." };
	}
	const originCheck = validateCloudHttpsOrigin(data.baseUrl);
	if (!originCheck.ok) {
		return { cloudReady: false, cloudIssue: originCheck.error };
	}
	if (!data.hasApiKey) {
		return { cloudReady: false, cloudIssue: "An API key is required for Cloud Conversations." };
	}
	return { cloudReady: true, cloudIssue: null };
}

export function MagpieSettingsSection({
	onSynced,
	onFeedback,
	defaultOverridesOpen = false,
	cloudEnabled = false,
}: MagpieSettingsSectionProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const onSyncedRef = useRef(onSynced);
	onSyncedRef.current = onSynced;
	const onFeedbackRef = useRef(onFeedback);
	onFeedbackRef.current = onFeedback;
	const timersRef = useRef<number[]>([]);

	const formId = useId();
	const urlInputId = useId();
	const keyInputId = useId();

	const query = useQuery({
		queryKey: MAGPIE_SETTINGS_KEY,
		queryFn: () => api.magpieSettings(),
		retry: false,
	});

	const [overridesOpen, setOverridesOpen] = useState(defaultOverridesOpen);
	const [notice, setNotice] = useState<string | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const initializedOverridesOpen = useRef(defaultOverridesOpen);

	const data = query.data;
	const serverDraft = useMemo(() => buildMagpieDraft(data), [data]);

	useEffect(() => {
		if (defaultOverridesOpen) setOverridesOpen(true);
	}, [defaultOverridesOpen]);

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
			const nextDraft = buildMagpieDraft(updated);
			queryClient.setQueryData(MAGPIE_SETTINGS_KEY, updated);
			form.reset(nextDraft.values);
			if (!initializedOverridesOpen.current && nextDraft.hasAnyOverride) {
				initializedOverridesOpen.current = true;
				setOverridesOpen(true);
			}
			setFormError(null);
			const onlineCount = (updated.nodes ?? []).filter((n) => n.online).length;
			const { cloudReady: savedCloudReady } = resolveCloudStatus(updated);
			const message =
				onlineCount > 0
					? `Saved revision #${updated.revision} — pushing to ${onlineCount} online ${onlineCount === 1 ? "node" : "nodes"}${cloudEnabled && savedCloudReady ? " and Cloud Conversations" : ""}.`
					: cloudEnabled && savedCloudReady
						? `Saved revision #${updated.revision} — active for Cloud Conversations and will sync to nodes on connect.`
						: `Saved revision #${updated.revision} — will sync automatically when nodes connect.`;
			if (onFeedbackRef.current) {
				setNotice(null);
				onFeedbackRef.current(message);
			} else {
				setNotice(message);
			}
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
			void queryClient.invalidateQueries({ queryKey: CLOUD_MAGPIE_SETTINGS_KEY });
			schedulePostSyncRefresh();
		},
		onError: (cause: unknown) => {
			setFormError(cause instanceof Error ? cause.message : String(cause));
		},
	});

	const clearMutation = useMutation({
		mutationFn: () => api.deleteMagpieSettings(),
		onSuccess: (updated: MagpieSettingsResponse) => {
			const nextDraft = buildMagpieDraft(updated);
			queryClient.setQueryData(MAGPIE_SETTINGS_KEY, updated);
			form.reset(nextDraft.values);
			setFormError(null);
			const message = `Cleared Magpie settings (revision #${updated.revision}). Nodes and Cloud Conversations will stop using Magpie.`;
			if (onFeedbackRef.current) {
				setNotice(null);
				onFeedbackRef.current("Disconnected Magpie gateway");
			} else {
				setNotice(message);
			}
			void invalidateHealthCache(queryClient);
			void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
			void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
			void queryClient.invalidateQueries({ queryKey: CLOUD_MAGPIE_SETTINGS_KEY });
			schedulePostSyncRefresh();
		},
		onError: (cause: unknown) => {
			setFormError(cause instanceof Error ? cause.message : String(cause));
		},
	});

	const form = useForm({
		defaultValues: serverDraft.values,
		validators: { onSubmit: magpieFormSchema },
		onSubmitInvalid: ({ formApi }) => {
			setNotice(null);
			if (formApi.state.errorMap.onSubmit?.overrides) {
				setOverridesOpen(true);
			}
		},
		onSubmit: async ({ value }) => {
			if (clearMutation.isPending) return;
			setFormError(null);
			setNotice(null);

			const nodeOverrides: Record<string, { baseUrl: string | null }> = {};
			const nodeIds = new Set<string>([...Object.keys(value.overrides), ...(data?.nodes?.map((n) => n.nodeId) ?? [])]);
			for (const nodeId of nodeIds) {
				const val = (value.overrides[nodeId] ?? "").trim();
				nodeOverrides[nodeId] = { baseUrl: val || null };
			}

			const payload: PutMagpieSettingsRequest = {
				baseUrl: value.baseUrl.trim(),
				...(value.clearApiKey ? { clearApiKey: true } : value.apiKey.trim() ? { apiKey: value.apiKey.trim() } : {}),
				nodeOverrides,
			};
			try {
				await saveMutation.mutateAsync(payload);
			} catch {
				// Error state is handled in saveMutation.onError.
			}
		},
	});

	const dirty = useSelector(form.store, (s) => s.isDirty);
	const baseUrlValue = useSelector(form.store, (s) => s.values.baseUrl);
	const clearApiKeyValue = useSelector(form.store, (s) => s.values.clearApiKey);
	const activeOverridesCount = useSelector(
		form.store,
		(s) => Object.values(s.values.overrides).filter((val) => val.trim().length > 0).length,
	);

	// Sync server values into local draft when first loaded or when not locally dirty.
	useEffect(() => {
		if (!data || dirty) return;
		form.reset(serverDraft.values);
		if (!initializedOverridesOpen.current && serverDraft.hasAnyOverride) {
			initializedOverridesOpen.current = true;
			setOverridesOpen(true);
		}
	}, [data, dirty, form, serverDraft]);

	const busy = saveMutation.isPending || clearMutation.isPending;

	const syncedNodeCount = useMemo(() => {
		if (!data?.configured || data.revision <= 0) return 0;
		return (data.nodes ?? []).filter((n) => n.syncedRevision === data.revision && !n.error).length;
	}, [data]);

	const handleDiscard = () => {
		if (!data) return;
		form.reset(serverDraft.values);
		setFormError(null);
		onFeedbackRef.current?.("Discarded unsaved Magpie changes");
	};

	if (query.isPending) {
		return (
			<section aria-labelledby="magpie-settings-title" data-magpie-settings="">
				<h2 id="magpie-settings-title" className="text-[14px] font-semibold text-ink">
					Magpie Gateway
				</h2>
				<div className="mt-3">
					<SkeletonLines lines={3} />
				</div>
			</section>
		);
	}

	if (query.isError || !data) {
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

	const magpieNodes = data.nodes ?? [];
	const onlineCount = magpieNodes.filter((n) => n.online).length;
	const { cloudReady, cloudIssue } = resolveCloudStatus(data);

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
						<Pill tone="green" title={`AES-256-GCM encrypted · rev #${data.revision}`}>
							<span data-magpie-sync-summary="">
								{magpieNodes.length > 0 ? `${syncedNodeCount}/${magpieNodes.length} synced` : `rev #${data.revision}`}
							</span>
						</Pill>
					) : (
						<Pill tone="neutral">Not configured</Pill>
					)}
					{cloudEnabled &&
						(cloudReady ? (
							<Pill tone="green" title="Public HTTPS gateway + API key active for Cloud Conversations">
								<span data-magpie-cloud-status="ready">Cloud ready</span>
							</Pill>
						) : data.configured && cloudIssue ? (
							<Pill tone="yellow" title={cloudIssue}>
								<span data-magpie-cloud-status="nodes-only">Nodes only</span>
							</Pill>
						) : null)}
				</div>
				<div className="flex items-center gap-2">
					{data.configured && (
						<span
							className="inline-flex items-center gap-1 text-[11px] text-subtle tnum"
							title={`AES-256-GCM encrypted vault · rev #${data.revision}`}
						>
							<Icon name="lock" size={12} />
							<span>rev #{data.revision}</span>
						</span>
					)}
					<button
						type="button"
						disabled={query.isFetching || busy}
						onClick={() => {
							void query.refetch();
							onSyncedRef.current?.();
						}}
						title={query.isFetching ? "Refreshing…" : "Refresh sync status"}
						aria-label="Refresh status"
						data-magpie-refresh=""
						className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
					>
						<Icon name="refresh" size={13} />
					</button>
				</div>
			</div>

			<p className="mt-1 text-[12px] text-muted">
				{cloudEnabled
					? "Configure once for both your nodes and Cloud Conversations. A public HTTPS URL with an API key powers Cloud Conversations automatically; API keys are encrypted at rest with AES-256-GCM."
					: "Configure once for your fleet. API keys are encrypted at rest with AES-256-GCM and synced automatically to online, reconnecting, and newly paired nodes."}
			</p>

			{cloudEnabled && data.legacyCloudBaseUrl && !data.configured && (
				<div className="mt-3" data-magpie-legacy-cloud-notice="">
					<Callout tone="neutral" title="Legacy Cloud Magpie active">
						<p className="text-[12px]">
							Cloud Conversations currently uses <code className="code-chip">{data.legacyCloudBaseUrl}</code>. Save your gateway URL and API
							key below to unify both nodes and Cloud Conversations.
						</p>
					</Callout>
				</div>
			)}

			{cloudEnabled && data.configured && !cloudReady && cloudIssue && (
				<p className="mt-2 text-[12px] text-muted" data-magpie-cloud-hint="">
					Cloud Conversations require a public <code className="code-chip">https://</code> URL (port 443) and API key ({cloudIssue})
				</p>
			)}

			{!data.vaultConfigured && (
				<div className="mt-3">
					<Callout tone="yellow" title="PIKA_VAULT_KEY is not configured on the server">
						<p className="text-[12px]">
							Set the <code className="code-chip">PIKA_VAULT_KEY</code> Worker secret (or server env var) to encrypt and sync API keys.
							Local loopback gateways without an API key can still be saved.
						</p>
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-3" role="status" data-magpie-notice="">
					<Callout title={notice} />
				</div>
			)}

			{formError && (
				<div className="mt-3" role="alert" data-magpie-error="">
					<Callout tone="red">{formError}</Callout>
				</div>
			)}

			<form
				id={formId}
				noValidate
				onSubmit={(event) => {
					event.preventDefault();
					if (busy) return;
					void form.handleSubmit();
				}}
				className="mt-3 border-t border-line"
				data-magpie-form=""
			>
				<div className="border-b border-line py-3.5">
					<div className="grid gap-3 sm:grid-cols-2">
						<form.Field name="baseUrl">
							{(field) => {
								const err = firstFieldError(field.state.meta.errors);
								return (
									<div className="min-w-0">
										<label htmlFor={urlInputId} className="mb-1 block text-[12px] font-medium text-ink">
											Default Gateway URL
										</label>
										<Input
											id={urlInputId}
											type="url"
											value={field.state.value}
											disabled={busy}
											onBlur={field.handleBlur}
											onChange={(event) => field.handleChange(event.target.value)}
											placeholder="https://magpie.example.com or http://127.0.0.1:3425"
											spellCheck={false}
											autoComplete="off"
											aria-invalid={Boolean(err) || undefined}
											data-magpie-base-url=""
										/>
										{err ? (
											<FormError className="mt-1">{err}</FormError>
										) : (
											<p className="mt-1 text-[11px] text-subtle">
												Origin only (trailing <code className="font-mono">/v1</code> is stripped automatically).
											</p>
										)}
									</div>
								);
							}}
						</form.Field>

						<form.Field name="apiKey">
							{(field) => {
								const err = firstFieldError(field.state.meta.errors);
								return (
									<div className="min-w-0">
										<label htmlFor={keyInputId} className="mb-1 block text-[12px] font-medium text-ink">
											API Key
										</label>
										<div className="relative flex items-center">
											<Input
												id={keyInputId}
												type="password"
												value={field.state.value}
												disabled={busy || clearApiKeyValue}
												onBlur={field.handleBlur}
												onChange={(event) => field.handleChange(event.target.value)}
												placeholder={
													clearApiKeyValue
														? "Saved key will be removed on save"
														: data.hasApiKey
															? `Saved (${data.keyHint ?? "••••"}) — leave blank to keep`
															: "sk-... (optional for local loopback)"
												}
												spellCheck={false}
												autoComplete="new-password"
												aria-invalid={Boolean(err) || undefined}
												data-magpie-api-key=""
												className={data.hasApiKey ? "pr-7" : undefined}
											/>
											{data.hasApiKey && (
												<button
													type="button"
													disabled={busy}
													onClick={() => {
														form.setFieldValue("clearApiKey", !clearApiKeyValue);
														field.handleChange("");
													}}
													title={clearApiKeyValue ? "Keep saved key" : `Clear saved key (${data.keyHint ?? "••••"})`}
													aria-label={clearApiKeyValue ? "Keep saved key" : `Clear saved (${data.keyHint ?? "••••"})`}
													data-magpie-clear-key-toggle=""
													className="absolute right-0.5 inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
												>
													<Icon name={clearApiKeyValue ? "rotateCcw" : "close"} size={12} />
												</button>
											)}
										</div>
										{err ? (
											<FormError className="mt-1">{err}</FormError>
										) : (
											<p className="mt-1 text-[11px] text-subtle">
												{data.hasApiKey && !clearApiKeyValue
													? `Saved (${data.keyHint ?? "••••"}) · write-only from browser.`
													: "Write-only from browser — plaintext is never returned after saving."}
											</p>
										)}
									</div>
								);
							}}
						</form.Field>
					</div>
				</div>

				{/* Collapsible Per-node URL Overrides with fixed right status column */}
				<div className="border-b border-line py-2.5">
					<button
						type="button"
						onClick={() => setOverridesOpen((open) => !open)}
						aria-expanded={overridesOpen}
						data-magpie-overrides-toggle=""
						className="-mx-1 flex h-7 w-[calc(100%+8px)] items-center justify-between gap-2 rounded-[4px] px-1 text-left transition-colors duration-[120ms] hover:bg-hover"
					>
						<span className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
							<Icon name={overridesOpen ? "chevronDown" : "chevronRight"} size={13} className="text-muted" />
							<span>Per-node URL overrides</span>
							{activeOverridesCount > 0 && <Pill tone="neutral">{activeOverridesCount}</Pill>}
						</span>
						<span className="hidden text-[11px] text-subtle sm:inline">Optional loopback or LAN gateway per node</span>
					</button>

					{overridesOpen && (
						<form.Field name="overrides">
							{(field) => (
								<div className="mt-2.5 pl-5" data-magpie-nodes-table="">
									{magpieNodes.length === 0 ? (
										<p className="py-1 text-[12px] text-muted" data-magpie-no-nodes="">
											No nodes paired yet. Once saved, settings will sync automatically to any node you join.
										</p>
									) : (
										<ul className="space-y-2">
											{magpieNodes.map((node) => {
												const isSyncedCurrent =
													data.configured && data.revision > 0 && node.syncedRevision === data.revision && !node.error;
												const statusTitle = node.error
													? `rev #${node.syncedRevision ?? "?"} · ${node.error}`
													: isSyncedCurrent
														? `Synced · rev #${node.syncedRevision}${node.modelCount != null ? ` · ${node.modelCount} ${node.modelCount === 1 ? "model" : "models"}` : ""}`
														: data.configured
															? node.online
																? "Syncing…"
																: "Pending · syncs on connect"
															: "Not configured";
												const overrideErr =
													field.state.meta.errors.length > 0 ? validateOptionalMagpieUrl(field.state.value[node.nodeId] ?? "") : undefined;
												return (
													<li key={node.nodeId} data-magpie-node-row={node.nodeId} className="space-y-1">
														<div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[136px_minmax(0,1fr)_72px] sm:gap-2.5">
															<div className="flex min-w-0 items-center gap-2">
																<span
																	className={cx("size-1.5 shrink-0 rounded-full", node.online ? "bg-green" : "bg-subtle/45")}
																	title={node.online ? "Online" : "Offline"}
																/>
																<span className="min-w-0 truncate text-[12px] font-medium text-ink">{node.name}</span>
															</div>

															<Input
																type="url"
																value={field.state.value[node.nodeId] ?? ""}
																disabled={busy}
																onBlur={field.handleBlur}
																onChange={(event) => {
																	const next = event.target.value;
																	field.handleChange({ ...field.state.value, [node.nodeId]: next });
																}}
																aria-label={`Gateway URL override for ${node.name}`}
																aria-invalid={Boolean(overrideErr) || undefined}
																placeholder={baseUrlValue.trim() ? `Inherit (${baseUrlValue.trim()})` : "Inherit default URL"}
																spellCheck={false}
																autoComplete="off"
																data-magpie-node-override={node.nodeId}
															/>

															<div
																className="flex items-center gap-1 text-[11px] tnum sm:justify-end"
																data-magpie-node-status={node.nodeId}
																title={statusTitle}
																aria-label={statusTitle}
															>
																{node.error ? (
																	<span className="inline-flex items-center gap-1 truncate text-red">
																		<Icon name="alert" size={12} />
																		<span className="truncate">Error</span>
																	</span>
																) : isSyncedCurrent ? (
																	<span className="inline-flex items-center gap-1 text-green">
																		<Icon name="checkCircle" size={12} />
																		<span>{node.modelCount ?? "OK"}</span>
																	</span>
																) : data.configured ? (
																	<span className={cx("inline-flex items-center gap-1", node.online ? "text-muted" : "text-subtle")}>
																		<Icon name="clock" size={12} />
																		<span>{node.online ? "Syncing" : "Pending"}</span>
																	</span>
																) : (
																	<span className="text-subtle">—</span>
																)}
															</div>
														</div>
														{overrideErr && <FormError className="sm:pl-[146px]">{overrideErr}</FormError>}
													</li>
												);
											})}
										</ul>
									)}
								</div>
							)}
						</form.Field>
					)}
				</div>

				{/* Footer row: online node summary + disconnect (and inline save when dirty or untouched) */}
				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2.5">
					<span className="inline-flex items-center gap-1.5 text-[12px] text-muted tnum">
						<Icon name="wifi" size={13} className="text-subtle" />
						<span>
							{onlineCount}/{magpieNodes.length} {magpieNodes.length === 1 ? "node" : "nodes"} online
						</span>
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
									clearMutation.mutate();
								}}
								data-magpie-disconnect=""
								className="text-red hover:bg-red-soft hover:text-red"
							>
								<Icon name="trash" size={13} />
								<span>{clearMutation.isPending ? "Clearing…" : "Clear & Disconnect"}</span>
							</Button>
						)}
						{!dirty && (
							<Button type="submit" variant="outline" disabled={busy} data-magpie-save="">
								{saveMutation.isPending ? "Encrypting & Syncing…" : cloudEnabled ? "Save & Sync" : "Save & Sync All Nodes"}
							</Button>
						)}
					</div>
				</div>
			</form>

			{/* Floating sticky unsaved changes bar when user edits any Magpie field */}
			{dirty && (
				<div
					data-magpie-sticky-bar=""
					className="sticky bottom-4 z-30 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-line-strong bg-float px-3.5 py-2 shadow-float"
				>
					<div className="flex items-center gap-2 text-[12px]">
						<span className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" />
						<span className="font-medium text-ink">Unsaved Magpie changes</span>
					</div>
					<div className="flex items-center gap-1.5">
						<Button type="button" variant="outline" disabled={busy} onClick={handleDiscard} data-magpie-discard="">
							Discard
						</Button>
						<Button type="submit" form={formId} disabled={busy} data-magpie-save="">
							{saveMutation.isPending ? "Encrypting & Syncing…" : cloudEnabled ? "Save & Sync" : "Save & Sync All Nodes"}
						</Button>
					</div>
				</div>
			)}
		</section>
	);
}

export { CloudMagpieSettingsSection } from "./settings/CloudSettingsSections";
