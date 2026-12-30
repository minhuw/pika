/**
 * Unified tenant-level Model Providers settings section (`RFC-016` §6.1, `vault:providers`).
 *
 * Strictly wired to `GET /api/v1/settings/providers`, `PUT /api/v1/settings/providers`, and
 * `DELETE /api/v1/settings/providers`. Shared by both Cloud (`ConversationDO` / Cloud Bots)
 * and paired `pika-node` machines — with read-only fleet node snapshot sync status and zero
 * per-node provider overrides.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CLOUD_MODELS_KEY, CLOUD_QUOTA_KEY } from "../../cloud/useCloudConversations";
import { useApi } from "../../lib/api";
import {
	CLOUD_MAX_CONTEXT_WINDOW,
	CLOUD_MAX_MAX_TOKENS,
	CLOUD_MIN_CONTEXT_WINDOW,
	CLOUD_MIN_MAX_TOKENS,
	validateCloudProviderModelLimits,
} from "../../lib/cloud";
import { invalidateHealthCache } from "../../lib/relay";
import type {
	ProviderKind,
	ProviderModelEntry,
	ProviderNodeSyncView,
	ProviderSettingsEntry,
	ProvidersSettingsResponse,
	PutProviderInput,
	PutProviderModelInput,
} from "../../lib/types";
import { errorMessage } from "../../nodes/workspace/threadCanvasHooks";
import { Icon, uiIcon } from "../icons";
import { Callout, cn, ErrorState, SkeletonLines, Switch } from "../ui";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";

export const PROVIDERS_SETTINGS_KEY = ["settings", "providers"] as const;

const MAX_PROVIDERS = 32;
const MAX_PROVIDER_MODELS = 256;
const MAX_API_KEY_LEN = 4096;
const PORTABLE_PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const PORTABLE_MODEL_ID_RE = /^[A-Za-z0-9~@][A-Za-z0-9._:/@~+-]{0,255}$/;
const ASCII_GRAPHIC_API_RE = /^[\x21-\x7e]{1,64}$/;

export const PROVIDER_API_ITEMS: readonly { value: string; label: string }[] = [
	{ value: "openai-completions", label: "OpenAI Completions" },
	{ value: "openai-responses", label: "OpenAI Responses" },
	{ value: "anthropic-messages", label: "Anthropic Messages" },
	{ value: "google-generative-ai", label: "Google Generative AI" },
];

export const PROVIDER_KIND_ITEMS: readonly { value: ProviderKind; label: string }[] = [
	{ value: "magpie", label: "Magpie Gateway" },
	{ value: "direct", label: "Direct provider" },
];

/**
 * Normalizes a provider API protocol without silently downgrading supported or custom server values
 * (e.g. `openai-responses` or `openai-codex-responses` is preserved verbatim).
 */
export function normalizeProviderApi(raw: string | undefined): string {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : "openai-completions";
}

export function validateProviderId(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("..") || !PORTABLE_PROVIDER_ID_RE.test(trimmed)) {
		return `Provider ID "${trimmed || "(empty)"}" must match ^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$ without "..".`;
	}
	return undefined;
}

export function validatePortableModelId(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("..") || !PORTABLE_MODEL_ID_RE.test(trimmed)) {
		return `Model ID "${trimmed || "(empty)"}" is not a valid portable model ID.`;
	}
	return undefined;
}

function parseUrlOriginAndNormalized(
	kind: ProviderKind,
	raw: string,
): { ok: true; normalized: string | undefined; origin: string | undefined } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) {
		if (kind === "magpie") return { ok: true, normalized: undefined, origin: undefined };
		return { ok: false, error: "Base URL is required for direct providers." };
	}
	if (trimmed.length > 2048) {
		return { ok: false, error: "Base URL exceeds maximum length." };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Base URL must be a valid HTTP(S) URL." };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "Base URL must use http:// or https://." };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Base URL must not embed credentials." };
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, error: "Base URL must not contain query parameters or fragments." };
	}
	if (!parsed.hostname) {
		return { ok: false, error: "Base URL must include a hostname." };
	}
	const defaultPort = parsed.protocol === "https:" ? "443" : "80";
	const portSuffix = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
	const origin = `${parsed.protocol}//${parsed.hostname.toLowerCase()}${portSuffix}`;
	const cleanPath = parsed.pathname.replace(/\/+$/, "");

	if (kind === "magpie") {
		if (cleanPath && cleanPath !== "/v1") {
			return { ok: false, error: "Gateway URL must be an origin (optionally ending in /v1)." };
		}
		return { ok: true, normalized: origin, origin };
	}
	return { ok: true, normalized: cleanPath ? `${origin}${cleanPath}` : origin, origin };
}

export function normalizeProviderBaseUrl(
	kind: ProviderKind,
	raw: string,
): { ok: true; normalized: string | undefined; origin: string | undefined } | { ok: false; error: string } {
	return parseUrlOriginAndNormalized(kind, raw);
}

function cloneCustomHeaders(raw: Record<string, string> | undefined | null): Record<string, string> {
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

function parseOptionalPositiveInt(raw: string): { ok: true; value: number | undefined } | { ok: false } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: true, value: undefined };
	if (!/^\d+$/.test(trimmed)) return { ok: false };
	const num = Number(trimmed);
	return Number.isSafeInteger(num) ? { ok: true, value: num } : { ok: false };
}

export interface EditableProviderRow {
	localKey: string;
	fromServer: boolean;
	id: string;
	name: string;
	kind: ProviderKind;
	api: string;
	baseUrl: string;
	apiKey: string;
	clearApiKey: boolean;
	enabled: boolean;
	contextWindowText: string;
	maxTokensText: string;
	originalBaseUrl: string | null;
	hasApiKey: boolean;
	keyHint: string | null;
	originalHeaders: Record<string, string>;
	headersCleared: boolean;
	confirmHeadersForNewOrigin: boolean;
	models: ProviderModelEntry[];
	newModelId: string;
	newModelName: string;
	modelsOpen: boolean;
	cloudReady?: boolean;
	cloudIssue?: string | null;
}

export function mapProviderEntryToEditable(entry: ProviderSettingsEntry): EditableProviderRow {
	const baseUrl = entry.baseUrl ?? "";
	const models = (entry.models ?? []).map((m) => ({ ...m }));
	return {
		localKey: `srv:${entry.id}`,
		fromServer: true,
		id: entry.id,
		name: entry.name ?? "",
		kind: entry.kind,
		api: normalizeProviderApi(entry.api),
		baseUrl,
		apiKey: "",
		clearApiKey: false,
		enabled: entry.enabled,
		contextWindowText: entry.contextWindow != null ? String(entry.contextWindow) : "",
		maxTokensText: entry.maxTokens != null ? String(entry.maxTokens) : "",
		originalBaseUrl: baseUrl.trim() ? baseUrl : null,
		hasApiKey: entry.hasApiKey,
		keyHint: entry.keyHint ?? null,
		originalHeaders: cloneCustomHeaders(entry.headers),
		headersCleared: false,
		confirmHeadersForNewOrigin: false,
		models,
		newModelId: "",
		newModelName: "",
		modelsOpen: models.length > 0,
		cloudReady: entry.cloudReady,
		cloudIssue: entry.cloudIssue ?? null,
	};
}

function rowOriginChanged(row: EditableProviderRow): boolean {
	if (!row.fromServer) return false;
	const prev = row.originalBaseUrl?.trim() ? parseUrlOriginAndNormalized(row.kind, row.originalBaseUrl) : null;
	const next = parseUrlOriginAndNormalized(row.kind, row.baseUrl);
	const prevOrigin = prev?.ok ? (prev.origin ?? null) : null;
	if (!next.ok) return true;
	const nextOrigin = next.origin ?? null;
	return prevOrigin !== nextOrigin;
}

export function serializeProvidersForSave(
	rows: readonly EditableProviderRow[],
): { ok: true; payload: PutProviderInput[] } | { ok: false; error: string } {
	if (rows.length > MAX_PROVIDERS) {
		return { ok: false, error: `At most ${MAX_PROVIDERS} providers are allowed.` };
	}
	const seenIds = new Set<string>();
	const payload: PutProviderInput[] = [];

	for (const row of rows) {
		const id = row.id.trim();
		const idErr = validateProviderId(id);
		if (idErr) return { ok: false, error: idErr };
		const idLower = id.toLowerCase();
		if (seenIds.has(idLower)) {
			return { ok: false, error: `Duplicate provider ID "${id}".` };
		}
		seenIds.add(idLower);

		const label = row.name.trim() || id;
		if (idLower === "magpie" && row.kind !== "magpie") {
			return { ok: false, error: 'Provider ID "magpie" is reserved for Magpie Gateway.' };
		}

		const urlRes = parseUrlOriginAndNormalized(row.kind, row.baseUrl);
		if (!urlRes.ok) {
			return { ok: false, error: `${label}: ${urlRes.error}` };
		}

		const normalizedApi = normalizeProviderApi(row.api);
		if (!ASCII_GRAPHIC_API_RE.test(normalizedApi)) {
			return { ok: false, error: `${label}: Invalid API protocol "${normalizedApi}".` };
		}

		const originChanged = rowOriginChanged(row);
		const trimmedKey = row.apiKey.trim();
		if (!row.clearApiKey && trimmedKey) {
			if (trimmedKey.length > MAX_API_KEY_LEN) {
				return { ok: false, error: `${label}: API key exceeds maximum allowed length.` };
			}
			for (let i = 0; i < trimmedKey.length; i += 1) {
				const code = trimmedKey.charCodeAt(i);
				if (code < 0x20 || code === 0x7f) {
					return { ok: false, error: `${label}: API key must not contain control characters.` };
				}
			}
		} else if (!row.clearApiKey && row.hasApiKey && originChanged) {
			return {
				ok: false,
				error: `${label}: Base URL origin changed — enter a new API key or clear the saved key.`,
			};
		}

		const headerKeys = Object.keys(row.originalHeaders);
		let headersToSend: Record<string, string> | undefined;
		if (headerKeys.length > 0 && !row.headersCleared) {
			if (originChanged && !row.confirmHeadersForNewOrigin) {
				return {
					ok: false,
					error: `${label}: Base URL origin changed — clear custom headers (${headerKeys.join(", ")}) or confirm keeping them for the new origin.`,
				};
			}
			headersToSend = { ...row.originalHeaders };
		}

		const parsedCw = parseOptionalPositiveInt(row.contextWindowText);
		if (!parsedCw.ok) {
			return { ok: false, error: `${label}: Context window must be a whole number of tokens.` };
		}
		const parsedMt = parseOptionalPositiveInt(row.maxTokensText);
		if (!parsedMt.ok) {
			return { ok: false, error: `${label}: Max output tokens must be a whole number of tokens.` };
		}
		const limitErr = validateCloudProviderModelLimits(parsedCw.value, parsedMt.value);
		if (limitErr) {
			return { ok: false, error: `${label}: ${limitErr}` };
		}

		if (row.models.length > MAX_PROVIDER_MODELS) {
			return { ok: false, error: `${label}: At most ${MAX_PROVIDER_MODELS} models per provider are allowed.` };
		}
		const seenModels = new Set<string>();
		const serializedModels: PutProviderModelInput[] = [];
		for (const model of row.models) {
			const modelId = model.id.trim();
			const modelErr = validatePortableModelId(modelId);
			if (modelErr) return { ok: false, error: `${label}: ${modelErr}` };
			if (seenModels.has(modelId)) {
				return { ok: false, error: `${label}: Duplicate model ID "${modelId}".` };
			}
			seenModels.add(modelId);
			const modelLimitErr = validateCloudProviderModelLimits(model.contextWindow, model.maxTokens);
			if (modelLimitErr) {
				return { ok: false, error: `${label} (${modelId}): ${modelLimitErr}` };
			}
			serializedModels.push({
				id: modelId,
				...(model.name?.trim() ? { name: model.name.trim() } : {}),
				...(model.api?.trim() ? { api: model.api.trim() } : {}),
				...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
				...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
				...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
				...(model.cost ? { cost: model.cost } : {}),
			});
		}

		payload.push({
			id,
			...(row.name.trim() ? { name: row.name.trim() } : {}),
			kind: row.kind,
			api: normalizedApi,
			...(urlRes.normalized !== undefined ? { baseUrl: urlRes.normalized } : {}),
			...(row.clearApiKey ? { clearApiKey: true } : trimmedKey ? { apiKey: trimmedKey } : {}),
			enabled: row.enabled,
			...(headersToSend ? { headers: headersToSend } : {}),
			...(serializedModels.length > 0 ? { models: serializedModels } : {}),
			...(parsedCw.value !== undefined ? { contextWindow: parsedCw.value } : {}),
			...(parsedMt.value !== undefined ? { maxTokens: parsedMt.value } : {}),
		});
	}

	return { ok: true, payload };
}

function nextMagpieDraftId(rows: readonly EditableProviderRow[]): { id: string; name: string } {
	const taken = new Set(rows.map((r) => r.id.trim().toLowerCase()));
	if (!taken.has("magpie")) return { id: "magpie", name: "Magpie" };
	if (!taken.has("magpie-local")) return { id: "magpie-local", name: "Magpie (Local)" };
	for (let i = 2; i <= 99; i += 1) {
		const candidate = `magpie-local-${i}`;
		if (!taken.has(candidate)) return { id: candidate, name: `Magpie (${i})` };
	}
	return { id: "", name: "Magpie" };
}

function describeNodeSync(
	node: ProviderNodeSyncView,
	tenantRev: number,
	hasProviders: boolean,
): { tone: "red" | "yellow" | "green" | "muted"; label: string; title: string } {
	const nodeRev = node.snapshotRev ?? node.syncedRevision;
	const needsUpgrade = node.online && !node.cloudAgentV1;
	if (node.error) {
		return {
			tone: "red",
			label: node.error,
			title: `rev #${nodeRev ?? "?"}: ${node.error}`,
		};
	}
	if (needsUpgrade) {
		return {
			tone: "yellow",
			label: "pika-node < 0.11.0",
			title: "Online node lacks cloud_agent_v1; upgrade to pika-node 0.11.0+ for automatic provider snapshot sync.",
		};
	}
	const counts: string[] = [];
	if (node.providerCount != null) {
		counts.push(`${node.providerCount} ${node.providerCount === 1 ? "provider" : "providers"}`);
	}
	if (node.modelCount != null) {
		counts.push(`${node.modelCount} ${node.modelCount === 1 ? "model" : "models"}`);
	}
	const countSuffix = counts.length > 0 ? ` (${counts.join(", ")})` : "";
	if (nodeRev != null && nodeRev === tenantRev && (tenantRev > 0 || !hasProviders)) {
		return {
			tone: "green",
			label: `rev #${nodeRev}${countSuffix}`,
			title: `Synced to snapshot rev #${nodeRev}${countSuffix}`,
		};
	}
	if (tenantRev > 0 || hasProviders) {
		const revDetail = nodeRev != null ? ` · rev #${nodeRev}/${tenantRev}` : "";
		return {
			tone: "muted",
			label: `${node.online ? "Syncing" : "Pending"}${revDetail}`,
			title: node.online
				? `Syncing snapshot rev #${tenantRev}${nodeRev != null ? ` (current #${nodeRev})` : ""}`
				: `Pending snapshot rev #${tenantRev} — syncs on connect`,
		};
	}
	return { tone: "muted", label: "—", title: "No provider snapshot synced yet" };
}

export interface UnifiedProvidersSectionProps {
	/** Invoked after saving or clearing providers so live node & cloud model pickers refresh. */
	onSynced?: () => void;
	/** Optional toast feedback callback. */
	onFeedback?: (message: string) => void;
	/** Whether Cloud Conversations / Cloud Bots are available on this server. Defaults to true. */
	cloudEnabled?: boolean;
}

export function UnifiedProvidersSection({
	onSynced,
	onFeedback,
	cloudEnabled = true,
}: UnifiedProvidersSectionProps) {
	const api = useApi();
	const queryClient = useQueryClient();
	const formId = useId();

	const onSyncedRef = useRef(onSynced);
	onSyncedRef.current = onSynced;
	const onFeedbackRef = useRef(onFeedback);
	onFeedbackRef.current = onFeedback;
	const timersRef = useRef<number[]>([]);

	const query = useQuery({
		queryKey: PROVIDERS_SETTINGS_KEY,
		queryFn: () => api.providersSettings(),
		retry: false,
	});

	const [rows, setRows] = useState<EditableProviderRow[]>([]);
	const [dirty, setDirty] = useState(false);
	const [confirmClearAll, setConfirmClearAll] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [formError, setFormError] = useState<string | null>(null);

	const data = query.data;

	useEffect(() => {
		return () => {
			for (const id of timersRef.current) window.clearTimeout(id);
			timersRef.current = [];
		};
	}, []);

	useEffect(() => {
		if (!data || dirty) return;
		setRows((data.providers ?? []).map(mapProviderEntryToEditable));
	}, [data, dirty]);

	const schedulePostSyncRefresh = () => {
		for (const id of timersRef.current) window.clearTimeout(id);
		timersRef.current = [];
		onSyncedRef.current?.();
		for (const delay of [900, 2400]) {
			const id = window.setTimeout(() => {
				void queryClient.invalidateQueries({ queryKey: PROVIDERS_SETTINGS_KEY });
				onSyncedRef.current?.();
			}, delay);
			timersRef.current.push(id);
		}
	};

	const invalidateAfterMutation = () => {
		void queryClient.invalidateQueries({ queryKey: PROVIDERS_SETTINGS_KEY });
		void invalidateHealthCache(queryClient);
		void queryClient.invalidateQueries({ queryKey: CLOUD_MODELS_KEY });
		void queryClient.invalidateQueries({ queryKey: CLOUD_QUOTA_KEY });
		schedulePostSyncRefresh();
	};

	const saveMutation = useMutation({
		mutationFn: (providers: PutProviderInput[]) => api.saveProvidersSettings({ providers }),
		onSuccess: (updated: ProvidersSettingsResponse) => {
			queryClient.setQueryData(PROVIDERS_SETTINGS_KEY, updated);
			setRows((updated.providers ?? []).map(mapProviderEntryToEditable));
			setDirty(false);
			setConfirmClearAll(false);
			setFormError(null);
			const rev = updated.snapshotRev ?? updated.revision;
			const capableOnline = (updated.nodes ?? []).filter((n) => n.online && n.cloudAgentV1).length;
			const cloudReadyCount = (updated.providers ?? []).filter((p) => p.cloudReady).length;
			const msg =
				capableOnline > 0
					? `Saved snapshot rev #${rev} — syncing to ${capableOnline} online ${capableOnline === 1 ? "node" : "nodes"}${cloudEnabled && cloudReadyCount > 0 ? " and Cloud" : ""}.`
					: cloudEnabled && cloudReadyCount > 0
						? `Saved snapshot rev #${rev} — active for Cloud and queued for nodes on connect.`
						: `Saved snapshot rev #${rev} — will sync automatically when nodes connect.`;
			if (onFeedbackRef.current) {
				setNotice(null);
				onFeedbackRef.current(msg);
			} else {
				setNotice(msg);
			}
			invalidateAfterMutation();
		},
		onError: (cause: unknown) => {
			setFormError(errorMessage(cause));
		},
	});

	const clearMutation = useMutation({
		mutationFn: () => api.deleteProvidersSettings(),
		onSuccess: (updated: ProvidersSettingsResponse) => {
			queryClient.setQueryData(PROVIDERS_SETTINGS_KEY, updated);
			setRows([]);
			setDirty(false);
			setConfirmClearAll(false);
			setFormError(null);
			const rev = updated.snapshotRev ?? updated.revision;
			const msg = `Cleared all model providers (snapshot rev #${rev}).`;
			if (onFeedbackRef.current) {
				setNotice(null);
				onFeedbackRef.current(msg);
			} else {
				setNotice(msg);
			}
			invalidateAfterMutation();
		},
		onError: (cause: unknown) => {
			setFormError(errorMessage(cause));
		},
	});

	const busy = saveMutation.isPending || clearMutation.isPending;

	const addMagpieProvider = () => {
		if (rows.length >= MAX_PROVIDERS) {
			setFormError(`At most ${MAX_PROVIDERS} providers are allowed.`);
			return;
		}
		const { id, name } = nextMagpieDraftId(rows);
		setDirty(true);
		setConfirmClearAll(false);
		setFormError(null);
		setRows((prev) => [
			...prev,
			{
				localKey: `new-magpie:${Date.now()}:${prev.length}`,
				fromServer: false,
				id,
				name,
				kind: "magpie",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				clearApiKey: false,
				enabled: true,
				contextWindowText: "",
				maxTokensText: "",
				originalBaseUrl: null,
				hasApiKey: false,
				keyHint: null,
				originalHeaders: {},
				headersCleared: false,
				confirmHeadersForNewOrigin: false,
				models: [],
				newModelId: "",
				newModelName: "",
				modelsOpen: false,
			},
		]);
	};

	const addDirectProvider = () => {
		if (rows.length >= MAX_PROVIDERS) {
			setFormError(`At most ${MAX_PROVIDERS} providers are allowed.`);
			return;
		}
		setDirty(true);
		setConfirmClearAll(false);
		setFormError(null);
		setRows((prev) => [
			...prev,
			{
				localKey: `new-direct:${Date.now()}:${prev.length}`,
				fromServer: false,
				id: "",
				name: "",
				kind: "direct",
				api: "openai-completions",
				baseUrl: "",
				apiKey: "",
				clearApiKey: false,
				enabled: true,
				contextWindowText: "",
				maxTokensText: "",
				originalBaseUrl: null,
				hasApiKey: false,
				keyHint: null,
				originalHeaders: {},
				headersCleared: false,
				confirmHeadersForNewOrigin: false,
				models: [],
				newModelId: "",
				newModelName: "",
				modelsOpen: false,
			},
		]);
	};

	const addModelToRow = (idx: number) => {
		const target = rows[idx];
		if (!target) return;
		const modelId = target.newModelId.trim();
		const err = validatePortableModelId(modelId);
		if (err) {
			setFormError(err);
			return;
		}
		if (target.models.some((m) => m.id === modelId)) {
			setFormError(`Model "${modelId}" is already listed on ${target.name || target.id || "this provider"}.`);
			return;
		}
		if (target.models.length >= MAX_PROVIDER_MODELS) {
			setFormError(`At most ${MAX_PROVIDER_MODELS} models per provider are allowed.`);
			return;
		}
		setDirty(true);
		setFormError(null);
		setRows((prev) =>
			prev.map((r, i) =>
				i === idx
					? {
							...r,
							models: [
								...r.models,
								{
									id: modelId,
									...(r.newModelName.trim() ? { name: r.newModelName.trim() } : {}),
								},
							],
							newModelId: "",
							newModelName: "",
							modelsOpen: true,
						}
					: r,
			),
		);
	};

	const handleDiscard = () => {
		if (!data) return;
		setRows((data.providers ?? []).map(mapProviderEntryToEditable));
		setDirty(false);
		setConfirmClearAll(false);
		setFormError(null);
		onFeedbackRef.current?.("Discarded unsaved provider changes");
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		const serialized = serializeProvidersForSave(rows);
		if (!serialized.ok) {
			setFormError(serialized.error);
			return;
		}
		setFormError(null);
		saveMutation.mutate(serialized.payload);
	};

	const nodes = data?.nodes ?? [];
	const tenantRev = data ? (data.snapshotRev ?? data.revision) : 0;
	const onlineNodesCount = useMemo(() => nodes.filter((n) => n.online).length, [nodes]);
	const syncedNodesCount = useMemo(() => {
		if (!data || tenantRev <= 0) return 0;
		return nodes.filter((n) => (n.snapshotRev ?? n.syncedRevision) === tenantRev && !n.error).length;
	}, [data, nodes, tenantRev]);

	if (query.isPending) {
		return (
			<section aria-labelledby="unified-providers-title" data-unified-providers-section="">
				<h2 id="unified-providers-title" className="text-ui font-semibold text-ink">
					Model Providers
				</h2>
				<div className="mt-3">
					<SkeletonLines lines={3} />
				</div>
			</section>
		);
	}

	if (query.isError || !data) {
		return (
			<section aria-labelledby="unified-providers-title" data-unified-providers-section="">
				<h2 id="unified-providers-title" className="text-ui font-semibold text-ink">
					Model Providers
				</h2>
				<div className="mt-3">
					<ErrorState error={query.error} onRetry={() => void query.refetch()} />
				</div>
			</section>
		);
	}

	const savedProviders = data.providers ?? [];

	return (
		<section aria-labelledby="unified-providers-title" data-unified-providers-section="">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<h2 id="unified-providers-title" className="text-ui font-semibold text-ink">
						Model Providers
					</h2>
					{!data.vaultConfigured ? (
						<Badge variant="yellow">Vault key not set</Badge>
					) : savedProviders.length > 0 ? (
						<Badge variant="green" title={`AES-256-GCM encrypted · snapshot rev #${tenantRev}`}>
							<span data-providers-summary="">
								{savedProviders.length} {savedProviders.length === 1 ? "provider" : "providers"}
								{nodes.length > 0 && tenantRev > 0 ? ` · ${syncedNodesCount}/${nodes.length} synced` : ""}
							</span>
						</Badge>
					) : (
						<Badge variant="neutral">Not configured</Badge>
					)}
					<Badge variant="neutral" title={`Tenant snapshot revision #${tenantRev}`}>
						<span data-providers-snapshot-rev="" className="font-mono tnum">
							rev #{tenantRev}
						</span>
					</Badge>
				</div>
				<div className="flex items-center gap-2">
					<span className="inline-flex items-center gap-1 text-meta text-subtle" title="AES-256-GCM encrypted tenant vault">
						<Icon name="lock" {...uiIcon(14)} />
						<span>Tenant vault</span>
					</span>
					<button
						type="button"
						disabled={query.isFetching || busy}
						aria-busy={query.isFetching || undefined}
						onClick={() => {
							void query.refetch();
							onSyncedRef.current?.();
						}}
						title={query.isFetching ? "Refreshing…" : "Refresh providers and node sync status"}
						aria-label="Refresh providers status"
						data-providers-refresh=""
						className="inline-flex size-6 items-center justify-center rounded-xs text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
					>
						<Icon name="refresh" {...uiIcon(14)} />
					</button>
				</div>
			</div>

			<p className="mt-1 text-meta text-muted">
				Single tenant-level provider configuration shared by Cloud Conversations, Cloud Bots, and all paired{" "}
				<code className="code-chip">pika-node</code> machines. API keys are encrypted at rest with AES-256-GCM and synced automatically.
			</p>

			{!data.vaultConfigured && (
				<div className="mt-3" data-providers-vault-warning="">
					<Callout tone="yellow" title="PIKA_VAULT_KEY is not configured on the server">
						<p className="text-meta">
							Set the <code className="code-chip">PIKA_VAULT_KEY</code> Worker secret (or server env var) to encrypt and sync API keys.
							Keyless local loopback gateways can still be saved for paired nodes.
						</p>
					</Callout>
				</div>
			)}

			{notice && (
				<div className="mt-3" role="status" data-providers-notice="">
					<Callout title={notice} />
				</div>
			)}

			{formError && (
				<div className="mt-3" data-providers-error="">
					<Callout tone="red">{formError}</Callout>
				</div>
			)}

			<form id={formId} noValidate onSubmit={handleSave} className="mt-3 border-t border-line" data-providers-form="">
				<div className="py-3" data-providers-list="">
					{rows.length === 0 ? (
						<p className="py-2 text-meta text-muted" data-providers-empty="">
							No model providers configured yet. Add Magpie Gateway or a direct provider to enable models across Cloud and paired nodes.
						</p>
					) : (
						<div className="space-y-3">
							{rows.map((row, idx) => {
								const rowApi = normalizeProviderApi(row.api);
								const rowApiItems = PROVIDER_API_ITEMS.some((opt) => opt.value === rowApi)
									? PROVIDER_API_ITEMS
									: [...PROVIDER_API_ITEMS, { value: rowApi, label: rowApi }];
								const originChanged = rowOriginChanged(row);
								const headerKeys = Object.keys(row.originalHeaders);
								const isReservedMagpieId = row.id.trim().toLowerCase() === "magpie";
								const label = row.name.trim() || row.id.trim() || (row.kind === "magpie" ? "Magpie Gateway" : `Provider ${idx + 1}`);

								return (
									<div
										key={row.localKey}
										data-provider-row={row.id || idx}
										className="space-y-2.5 rounded-sm bg-soft/45 p-3"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex min-w-0 flex-wrap items-center gap-2">
												<Switch
													checked={row.enabled}
													disabled={busy}
													aria-label={`Enable ${label}`}
													data-provider-enabled={idx}
													onCheckedChange={(checked) => {
														setDirty(true);
														setFormError(null);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, enabled: checked } : r)));
													}}
												/>
												<span className="truncate text-ui font-medium text-ink">{label}</span>
												<Badge variant="neutral">{row.kind === "magpie" ? "Magpie" : "Direct"}</Badge>
												{cloudEnabled &&
													row.fromServer &&
													typeof row.cloudReady === "boolean" &&
													(row.cloudReady ? (
														<Badge variant="green" title="Public HTTPS URL and API key ready for Cloud Conversations & Bots">
															<span data-provider-cloud-status="ready">Cloud ready</span>
														</Badge>
													) : (
														<Badge variant="yellow" title={row.cloudIssue ?? "Synced to nodes only"}>
															<span data-provider-cloud-status="nodes-only">Nodes only</span>
														</Badge>
													))}
											</div>
											<button
												type="button"
												disabled={busy}
												onClick={() => {
													setDirty(true);
													setFormError(null);
													setRows((prev) => prev.filter((_, i) => i !== idx));
												}}
												aria-label={`Remove provider ${label}`}
												data-provider-remove={idx}
												className="inline-flex size-6 items-center justify-center rounded-xs text-subtle transition-colors duration-[120ms] hover:bg-red-soft hover:text-red disabled:opacity-50"
											>
												<Icon name="trash" {...uiIcon(14)} />
											</button>
										</div>

										{cloudEnabled && row.fromServer && !row.cloudReady && row.cloudIssue && (
											<p className="text-meta text-muted" data-provider-cloud-issue={row.id || idx}>
												{row.cloudIssue}
											</p>
										)}

										<div className="grid gap-2 sm:grid-cols-2">
											<div className="min-w-0">
												<label htmlFor={`${formId}-${idx}-id`} className="mb-1 block text-meta font-medium text-muted">
													Provider ID
												</label>
												<Input
													id={`${formId}-${idx}-id`}
													mono
													value={row.id}
													disabled={busy}
													onChange={(e) => {
														setDirty(true);
														setFormError(null);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, id: e.target.value } : r)));
													}}
													placeholder={row.kind === "magpie" ? "magpie" : "e.g. anthropic, openai, ollama"}
													aria-label={`Provider ID ${idx + 1}`}
													spellCheck={false}
													autoComplete="off"
													data-provider-id={idx}
												/>
												{isReservedMagpieId && row.kind !== "magpie" && (
													<p className="mt-0.5 text-meta text-yellow">
														ID <code className="code-chip">magpie</code> is reserved for Magpie Gateway.
													</p>
												)}
											</div>

											<div className="min-w-0">
												<label htmlFor={`${formId}-${idx}-name`} className="mb-1 block text-meta font-medium text-muted">
													Display name
												</label>
												<Input
													id={`${formId}-${idx}-name`}
													value={row.name}
													disabled={busy}
													onChange={(e) => {
														setDirty(true);
														setFormError(null);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)));
													}}
													placeholder={row.kind === "magpie" ? "Magpie" : "e.g. Anthropic Direct"}
													aria-label={`Provider name ${idx + 1}`}
													autoComplete="off"
													data-provider-name={idx}
												/>
											</div>

											<div className="min-w-0">
												<span className="mb-1 block text-meta font-medium text-muted">Kind</span>
												<Select
													items={PROVIDER_KIND_ITEMS}
													value={row.kind}
													disabled={busy || (isReservedMagpieId && row.kind === "magpie")}
													onValueChange={(next) => {
														if (next !== "magpie" && next !== "direct") return;
														setDirty(true);
														setFormError(null);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, kind: next } : r)));
													}}
												>
													<SelectTrigger
														size="sm"
														aria-label={`Provider kind ${idx + 1}`}
														data-provider-kind={idx}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{PROVIDER_KIND_ITEMS.map((opt) => (
															<SelectItem key={opt.value} value={opt.value} data-provider-kind-option={opt.value}>
																{opt.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</div>

											<div className="min-w-0">
												<span className="mb-1 block text-meta font-medium text-muted">API Protocol</span>
												<Select
													items={rowApiItems}
													value={rowApi}
													disabled={busy}
													onValueChange={(next) => {
														if (!next) return;
														setDirty(true);
														setFormError(null);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, api: next } : r)));
													}}
												>
													<SelectTrigger
														size="sm"
														aria-label={`API Protocol ${idx + 1}`}
														data-provider-api={idx}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{rowApiItems.map((opt) => (
															<SelectItem key={opt.value} value={opt.value} data-provider-api-option={opt.value}>
																{opt.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</div>

											<div className="min-w-0 sm:col-span-2">
												<label htmlFor={`${formId}-${idx}-url`} className="mb-1 block text-meta font-medium text-muted">
													Base URL
												</label>
												<Input
													id={`${formId}-${idx}-url`}
													mono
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
													placeholder={row.kind === "magpie" ? "https://magpie.example.com" : "https://api.openai.com/v1"}
													aria-label={`Provider Base URL ${idx + 1}`}
													spellCheck={false}
													autoComplete="off"
													data-provider-url={idx}
												/>
												<p className="mt-0.5 text-meta text-subtle" data-provider-url-hint={idx}>
													{row.kind === "magpie"
														? "Gateway origin, e.g. https://magpie.example.com or http://127.0.0.1:3425"
														: "Endpoint URL, e.g. https://api.openai.com/v1 or http://127.0.0.1:11434/v1"}
												</p>
											</div>

											<div className="min-w-0 sm:col-span-2">
												<label htmlFor={`${formId}-${idx}-key`} className="mb-1 block text-meta font-medium text-muted">
													API Key
												</label>
												<div className="relative flex items-center">
													<Input
														id={`${formId}-${idx}-key`}
														mono
														type="password"
														value={row.apiKey}
														disabled={busy || row.clearApiKey}
														onChange={(e) => {
															setDirty(true);
															setFormError(null);
															setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, apiKey: e.target.value } : r)));
														}}
														placeholder={
															row.clearApiKey
																? "Saved key will be removed on save"
																: row.hasApiKey && originChanged
																	? "Origin changed — enter new key or clear saved key"
																	: row.hasApiKey
																		? "Leave blank to keep saved key"
																		: "sk-..."
														}
														aria-label={`Provider API Key ${idx + 1}`}
														spellCheck={false}
														autoComplete="new-password"
														data-provider-key={idx}
														className={row.hasApiKey ? "pr-7" : undefined}
													/>
													{row.hasApiKey && (
														<button
															type="button"
															disabled={busy}
															onClick={() => {
																setDirty(true);
																setFormError(null);
																setRows((prev) =>
																	prev.map((r, i) =>
																		i === idx ? { ...r, clearApiKey: !r.clearApiKey, apiKey: "" } : r,
																	),
																);
															}}
															title={row.clearApiKey ? "Keep saved API key" : `Clear saved key (${row.keyHint ?? "••••"})`}
															aria-label={row.clearApiKey ? "Keep saved API key" : `Clear saved key (${row.keyHint ?? "••••"})`}
															data-provider-clear-key={idx}
															className="absolute right-0.5 inline-flex size-6 items-center justify-center rounded-xs text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
														>
															<Icon name={row.clearApiKey ? "rotateCcw" : "close"} {...uiIcon(14)} />
														</button>
													)}
												</div>
												<p className="mt-0.5 text-meta text-subtle" data-provider-key-hint={idx}>
													{row.clearApiKey
														? "Saved API key will be removed when saved."
														: row.hasApiKey
															? `Saved (${row.keyHint ?? "••••"}) · write-only.`
															: "Write-only; optional for local loopback endpoints."}
												</p>
											</div>

											<div className="min-w-0">
												<label htmlFor={`${formId}-${idx}-context-window`} className="mb-1 block text-meta font-medium text-muted">
													Context window (optional)
												</label>
												<Input
													id={`${formId}-${idx}-context-window`}
													type="number"
													inputMode="numeric"
													min={CLOUD_MIN_CONTEXT_WINDOW}
													max={CLOUD_MAX_CONTEXT_WINDOW}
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
													placeholder="e.g. 128000"
													aria-label={`Provider context window ${idx + 1}`}
													data-provider-context-window={idx}
													className="tnum"
												/>
											</div>

											<div className="min-w-0">
												<label htmlFor={`${formId}-${idx}-max-tokens`} className="mb-1 block text-meta font-medium text-muted">
													Max output tokens (optional)
												</label>
												<Input
													id={`${formId}-${idx}-max-tokens`}
													type="number"
													inputMode="numeric"
													min={CLOUD_MIN_MAX_TOKENS}
													max={CLOUD_MAX_MAX_TOKENS}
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
													placeholder="e.g. 8192"
													aria-label={`Provider max output tokens ${idx + 1}`}
													data-provider-max-tokens={idx}
													className="tnum"
												/>
											</div>
										</div>

										{headerKeys.length > 0 && (
											<div
												data-provider-headers-bar={idx}
												className={cn(
													"flex flex-wrap items-center justify-between gap-2 rounded-xs px-2.5 py-1.5 text-meta",
													originChanged && !row.headersCleared
														? "bg-yellow-soft/60 text-ink"
														: "bg-page/70 text-muted",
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
															data-provider-restore-headers={idx}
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
												) : originChanged ? (
													<>
														<span className="min-w-0 flex-1">
															Base URL origin changed — custom headers ({headerKeys.join(", ")}) require clearing or confirmation.
														</span>
														<div className="flex flex-wrap items-center gap-2">
															<label className="inline-flex cursor-pointer items-center gap-1.5 text-meta font-medium text-ink">
																<input
																	type="checkbox"
																	checked={row.confirmHeadersForNewOrigin}
																	disabled={busy}
																	data-provider-confirm-headers={idx}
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
																data-provider-clear-headers={idx}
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
														<span data-provider-headers-preserved={idx}>
															Preserving {headerKeys.length} custom {headerKeys.length === 1 ? "header" : "headers"} ({headerKeys.join(", ")}) on same origin.
														</span>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={busy}
															data-provider-clear-headers={idx}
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

										{/* Optional portable models[] list display & editor */}
										<div className="pt-0.5" data-provider-models={idx}>
											<button
												type="button"
												onClick={() =>
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, modelsOpen: !r.modelsOpen } : r)))
												}
												aria-expanded={row.modelsOpen}
												data-provider-models-toggle={idx}
												className="inline-flex h-6 items-center gap-1 rounded-xs px-1.5 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
											>
												<Icon name={row.modelsOpen ? "chevronDown" : "chevronRight"} {...uiIcon(14)} />
												<span>
													Portable models ({row.models.length})
												</span>
											</button>

											{row.modelsOpen && (
												<div className="mt-2 space-y-2 pl-2">
													{row.models.length > 0 ? (
														<div className="flex flex-wrap gap-1.5">
															{row.models.map((model, modelIdx) => (
																<span
																	key={`${model.id}-${modelIdx}`}
																	data-provider-model-chip={model.id}
																	className="inline-flex h-6 items-center gap-1.5 rounded-xs bg-page px-2 text-meta text-ink"
																>
																	<span className="font-mono">{model.id}</span>
																	{model.name && model.name !== model.id && (
																		<span className="text-muted">{model.name}</span>
																	)}
																	<button
																		type="button"
																		disabled={busy}
																		aria-label={`Remove model ${model.id}`}
																		data-provider-model-remove={model.id}
																		onClick={() => {
																			setDirty(true);
																			setFormError(null);
																			setRows((prev) =>
																				prev.map((r, i) =>
																					i === idx
																						? { ...r, models: r.models.filter((_, mi) => mi !== modelIdx) }
																						: r,
																				),
																			);
																		}}
																		className="inline-flex size-4 items-center justify-center rounded-xs text-subtle hover:bg-hover hover:text-ink"
																	>
																		<Icon name="close" {...uiIcon(14)} />
																	</button>
																</span>
															))}
														</div>
													) : (
														<p className="text-meta text-subtle">
															Leave empty to auto-discover models from the gateway, or pin explicit portable model IDs below.
														</p>
													)}

													<div className="grid gap-1.5 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto] sm:items-center" data-provider-model-add-row={idx}>
														<Input
															mono
															value={row.newModelId}
															disabled={busy}
															onChange={(e) =>
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, newModelId: e.target.value } : r)),
																)
															}
															onKeyDown={(e) => {
																if (e.key === "Enter") {
																	e.preventDefault();
																	addModelToRow(idx);
																}
															}}
															placeholder="e.g. claude-sonnet-4-5"
															aria-label={`Add model ID for provider ${idx + 1}`}
															spellCheck={false}
															data-provider-model-id-input={idx}
														/>
														<Input
															value={row.newModelName}
															disabled={busy}
															onChange={(e) =>
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, newModelName: e.target.value } : r)),
																)
															}
															onKeyDown={(e) => {
																if (e.key === "Enter") {
																	e.preventDefault();
																	addModelToRow(idx);
																}
															}}
															placeholder="Display name (optional)"
															aria-label={`Add model name for provider ${idx + 1}`}
															data-provider-model-name-input={idx}
															className="font-sans"
														/>
														<Button
															type="button"
															size="sm"
															variant="outline"
															disabled={busy || !row.newModelId.trim()}
															onClick={() => addModelToRow(idx)}
															data-provider-model-add={idx}
															className="shrink-0 justify-self-start sm:justify-self-auto"
														>
															<Icon name="plus" {...uiIcon(14)} />
															<span>Add model</span>
														</Button>
													</div>
												</div>
											)}
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>

				{/* Add / Save / Clear actions row */}
				<div className="flex flex-wrap items-center justify-between gap-2 border-y border-line py-2.5">
					<div className="flex flex-wrap items-center gap-1.5">
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy || rows.length >= MAX_PROVIDERS}
							onClick={addMagpieProvider}
							data-provider-add-magpie=""
						>
							<Icon name="plus" {...uiIcon(14)} />
							<span>Add Magpie Gateway</span>
						</Button>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy || rows.length >= MAX_PROVIDERS}
							onClick={addDirectProvider}
							data-provider-add-direct=""
						>
							<Icon name="plus" {...uiIcon(14)} />
							<span>Add Direct Provider</span>
						</Button>
					</div>

					<div className="flex flex-wrap items-center gap-2">
						{savedProviders.length > 0 && !confirmClearAll && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => {
									setFormError(null);
									setNotice(null);
									setConfirmClearAll(true);
								}}
								data-providers-clear=""
								className="text-red hover:bg-red-soft hover:text-red"
							>
								<Icon name="trash" {...uiIcon(14)} />
								<span>Clear all</span>
							</Button>
						)}
						{!dirty && (
							<Button type="submit" variant="outline" size="sm" disabled={busy} data-providers-save="">
								{saveMutation.isPending ? "Saving & Syncing…" : "Save & Sync"}
							</Button>
						)}
					</div>
				</div>

				{confirmClearAll && (
					<div className="mt-3" data-providers-clear-confirm="">
						<Callout tone="red" title="Clear all model providers?">
							<p className="text-meta text-muted">
								Removes all saved providers and encrypted API keys from Cloud and paired nodes. Existing conversations and sessions stay intact.
							</p>
							<div className="mt-2.5 flex items-center gap-1.5">
								<Button
									type="button"
									variant="destructive"
									size="sm"
									disabled={busy}
									onClick={() => clearMutation.mutate()}
									data-providers-confirm-clear=""
								>
									{clearMutation.isPending ? "Clearing…" : "Confirm clear all"}
								</Button>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={busy}
									onClick={() => setConfirmClearAll(false)}
									data-providers-cancel-clear=""
								>
									Cancel
								</Button>
							</div>
						</Callout>
					</div>
				)}
			</form>

			{/* Read-only fleet node snapshot sync status */}
			<div className="mt-4" data-providers-nodes-sync="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 className="text-meta font-semibold text-ink">Fleet node snapshot sync</h3>
					<span className="inline-flex items-center gap-1.5 text-meta text-muted tnum">
						<Icon name="wifi" {...uiIcon(14)} className="text-subtle" />
						<span>
							{onlineNodesCount}/{nodes.length} {nodes.length === 1 ? "node" : "nodes"} online
						</span>
					</span>
				</div>
				<p className="mt-0.5 text-meta text-subtle">
					Read-only sync status. Paired nodes pull this tenant snapshot automatically without per-node overrides.
				</p>

				{nodes.length === 0 ? (
					<p className="mt-2 border-y border-line py-2.5 text-meta text-muted" data-providers-nodes-empty="">
						No nodes paired yet. Newly paired machines automatically pull the latest provider snapshot on connect.
					</p>
				) : (
					<ul className="mt-2 border-t border-line" data-providers-nodes-table="">
						{nodes.map((node) => {
							const needsUpgrade = node.online && !node.cloudAgentV1;
							const status = describeNodeSync(node, tenantRev, savedProviders.length > 0);
							return (
								<li
									key={node.nodeId}
									data-provider-node-row={node.nodeId}
									className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2"
								>
									<div className="flex min-w-0 items-center gap-2">
										<span
											className={cn("size-1.5 shrink-0 rounded-full", node.online ? "bg-green" : "bg-subtle/45")}
											title={node.online ? "Online" : "Offline"}
										/>
										<span className="min-w-0 truncate text-meta font-medium text-ink">{node.name}</span>
										{needsUpgrade && (
											<Badge variant="yellow" title="Upgrade to pika-node 0.11.0+ for automatic provider snapshot sync">
												<span data-provider-node-needs-upgrade={node.nodeId}>Needs upgrade</span>
											</Badge>
										)}
									</div>

									<div
										className="flex max-w-full shrink-0 items-center gap-1.5 text-meta tnum"
										data-provider-node-status={node.nodeId}
										title={status.title}
										aria-label={status.title}
									>
										{status.tone === "red" ? (
											<span className="inline-flex min-w-0 items-center gap-1 text-red">
												<Icon name="alert" {...uiIcon(14)} className="shrink-0" />
												<span className="truncate">{status.label}</span>
											</span>
										) : status.tone === "yellow" ? (
											<span className="inline-flex items-center gap-1 text-yellow">
												<Icon name="alert" {...uiIcon(14)} className="shrink-0" />
												<span>{status.label}</span>
											</span>
										) : status.tone === "green" ? (
											<span className="inline-flex items-center gap-1 text-green">
												<Icon name="checkCircle" {...uiIcon(14)} className="shrink-0" />
												<span>{status.label}</span>
											</span>
										) : (
											<span className="inline-flex items-center gap-1 text-muted">
												<Icon name="clock" {...uiIcon(14)} className="shrink-0 text-subtle" />
												<span>{status.label}</span>
											</span>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			{/* Floating sticky unsaved changes bar */}
			{dirty && (
				<div
					data-providers-sticky-bar=""
					className="sticky bottom-4 z-30 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-sm border border-line-strong bg-float px-3.5 py-2 shadow-float"
				>
					<div className="flex items-center gap-2 text-meta">
						<span className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" />
						<span className="font-medium text-ink">Unsaved provider changes</span>
					</div>
					<div className="flex items-center gap-1.5">
						<Button type="button" variant="outline" size="sm" disabled={busy} onClick={handleDiscard} data-providers-discard="">
							Discard
						</Button>
						<Button type="submit" form={formId} size="sm" disabled={busy} data-providers-save="">
							{saveMutation.isPending ? "Saving & Syncing…" : "Save & Sync"}
						</Button>
					</div>
				</div>
			)}
		</section>
	);
}
