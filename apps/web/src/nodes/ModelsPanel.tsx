import { useCallback, useEffect, useRef, useState } from "react";
import { BUTTON, Callout, cx, Pill } from "../components/ui";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import type { ModelAuthType, ModelLoginEventPayload, ModelLoginPromptSpec, ModelProviderStatus } from "./contract";

export interface ModelsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	/** Invoked whenever provider credentials change (login completes, logout, or Magpie sync). */
	onChanged?: () => void;
	/** When true, omits the outer card frame/title (e.g. when embedded inside a Dialog). */
	embedded?: boolean;
}

interface LoginProgressState {
	loginId: string;
	providerId: string;
	status: "running" | "complete" | "error" | "cancelled";
	events: ModelLoginEventPayload[];
	prompt?: { promptId: string; spec: ModelLoginPromptSpec };
}

/**
 * RFC-004 Phase 3 cancelable Models & Providers panel (`models.*`) plus
 * "Sync Magpie to Nodes" (pushing freshly entered credentials only).
 */
export function ModelsPanel({ nodeId, nodeName, client, onChanged, embedded = false }: ModelsPanelProps) {
	const onChangedRef = useRef(onChanged);
	onChangedRef.current = onChanged;
	const [providers, setProviders] = useState<ModelProviderStatus[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [errorReqId, setErrorReqId] = useState<string | null>(null);
	const [login, setLogin] = useState<LoginProgressState | null>(null);
	const [promptValue, setPromptValue] = useState("");
	const [busy, setBusy] = useState(false);

	// Sync Magpie to Nodes (freshly entered credentials only — never reads existing disk secrets).
	const [showMagpie, setShowMagpie] = useState(false);
	const [magpieProvider, setMagpieProvider] = useState("magpie");
	const [magpieApiKey, setMagpieApiKey] = useState("");
	const [magpieBaseUrl, setMagpieBaseUrl] = useState("");
	const [magpieResult, setMagpieResult] = useState<string | null>(null);

	const loadStatus = useCallback(async () => {
		setLoading(true);
		setError(null);
		setErrorReqId(null);
		try {
			const res = await client.modelsStatus(nodeId);
			setProviders(res.providers);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setLoading(false);
		}
	}, [client, nodeId]);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus]);

	useEffect(() => {
		return client.onEvent((eventNode, event) => {
			if (eventNode !== nodeId) return;
			if (event.type === "models.login_event") {
				const payload = event.event;
				setLogin((prev) => {
					if (prev && prev.loginId !== event.loginId) return prev;
					const base: LoginProgressState = prev ?? {
						loginId: event.loginId,
						providerId: payload.type === "complete" ? payload.providerId : "",
						status: "running",
						events: [],
					};
					const status =
						payload.type === "complete"
							? "complete"
							: payload.type === "error"
								? "error"
								: payload.type === "cancelled"
									? "cancelled"
									: base.status;
					return {
						...base,
						status,
						events: [...base.events, payload],
						...(status !== "running" ? { prompt: undefined } : {}),
					};
				});
				if (payload.type === "complete") {
					void loadStatus();
					onChangedRef.current?.();
				}
			} else if (event.type === "models.login_prompt") {
				setLogin((prev) => {
					if (prev && prev.loginId !== event.loginId) return prev;
					const base: LoginProgressState = prev ?? {
						loginId: event.loginId,
						providerId: "",
						status: "running",
						events: [],
					};
					return { ...base, prompt: { promptId: event.promptId, spec: event.prompt } };
				});
				setPromptValue("");
			} else if (event.type === "models.login_prompt_cancel") {
				setLogin((prev) => {
					if (!prev || prev.loginId !== event.loginId) return prev;
					return prev.prompt?.promptId === event.promptId ? { ...prev, prompt: undefined } : prev;
				});
			}
		});
	}, [client, nodeId, loadStatus]);

	const startLogin = async (providerId: string, authType: ModelAuthType) => {
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		try {
			const { loginId } = await client.modelsLoginStart(nodeId, providerId, authType);
			setLogin((prev) =>
				prev && prev.loginId === loginId
					? { ...prev, providerId: prev.providerId || providerId }
					: { loginId, providerId, status: "running", events: [] },
			);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const respondPrompt = async (cancelled = false) => {
		if (!login?.prompt) return;
		setBusy(true);
		try {
			await client.modelsLoginRespond(nodeId, {
				loginId: login.loginId,
				promptId: login.prompt.promptId,
				...(cancelled ? { cancelled: true } : { value: promptValue }),
			});
			setLogin((prev) => (prev ? { ...prev, prompt: undefined } : prev));
			setPromptValue("");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const cancelLogin = async () => {
		if (!login) return;
		setBusy(true);
		try {
			await client.modelsLoginCancel(nodeId, login.loginId);
			setLogin((prev) => (prev ? { ...prev, status: "cancelled", prompt: undefined } : prev));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const logoutProvider = async (providerId: string) => {
		setBusy(true);
		setError(null);
		try {
			await client.modelsLogout(nodeId, providerId);
			await loadStatus();
			onChanged?.();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const syncMagpie = async () => {
		if (!magpieApiKey.trim()) return;
		setBusy(true);
		setError(null);
		setMagpieResult(null);
		try {
			const res = await client.modelsSyncMagpie(nodeId, {
				providerId: magpieProvider.trim() || undefined,
				apiKey: magpieApiKey.trim(),
				...(magpieBaseUrl.trim() ? { baseUrl: magpieBaseUrl.trim() } : {}),
			});
			setMagpieApiKey("");
			const modelSuffix =
				typeof res.modelCount === "number" && res.modelCount > 0 ? ` (${res.modelCount} models discovered)` : "";
			setMagpieResult(
				res.synced
					? res.error
						? `Synced ${res.providerId ?? magpieProvider} to ${nodeName}, but discovery reported: ${res.error}`
						: `Synced freshly entered ${res.providerId ?? magpieProvider} credential to ${nodeName}${modelSuffix}.`
					: "Credential was not synced.",
			);
			await loadStatus();
			if (res.synced) onChanged?.();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className={cx(embedded ? "space-y-3" : "border-t border-line pt-4")} data-models-panel={nodeId}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				{!embedded ? (
					<div>
						<h3 className="text-[13.5px] font-semibold text-ink">Direct Providers · {nodeName}</h3>
						<p className="text-[12px] text-muted">Configure provider credentials directly on this node over E2E encrypted RPC.</p>
					</div>
				) : (
					<div className="text-[12px] text-muted">Configure provider credentials on {nodeName} over E2E encrypted RPC.</div>
				)}
				<div className="flex items-center gap-2">
					<button
						type="button"
						className={cx(BUTTON.secondary, "h-7 px-2.5 text-[12px]")}
						onClick={() => setShowMagpie((v) => !v)}
						data-toggle-magpie=""
					>
						Push Credential to Node
					</button>
					<button type="button" className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")} disabled={loading} onClick={() => void loadStatus()}>
						Refresh
					</button>
				</div>
			</div>

			{error && (
				<div className="mt-3">
					<Callout tone="red">
						{error}
						{errorReqId && (
							<span className="ml-2 font-mono text-[11px]" data-models-error-req-id={errorReqId}>
								Request ID: {errorReqId}
							</span>
						)}
					</Callout>
				</div>
			)}

			{login && (
				<div className="mt-3 rounded-sm border border-accent/40 bg-accent-soft/20 p-3 text-[12.5px]" data-models-login-flow={login.loginId}>
					<div className="flex items-center justify-between gap-2">
						<span className="font-medium text-ink">
							Login: {login.providerId} · <span className="capitalize">{login.status}</span>
						</span>
						{login.status === "running" ? (
							<button type="button" className={cx(BUTTON.secondary, "h-6 px-2 text-[11.5px]")} disabled={busy} onClick={() => void cancelLogin()} data-models-login-cancel="">
								Cancel
							</button>
						) : (
							<button type="button" className={cx(BUTTON.quiet, "h-6 px-2 text-[11.5px]")} onClick={() => setLogin(null)}>
								Dismiss
							</button>
						)}
					</div>
					{login.events.length > 0 && (
						<ul className="mt-2 space-y-1 text-[12px]">
							{login.events.map((ev, index) => (
								<li key={index} className="text-muted">
									{ev.type === "auth_url" ? (
										<>
											<a href={ev.url} target="_blank" rel="noreferrer" className="text-accent underline">
												{ev.url}
											</a>
											{ev.instructions && <span className="ml-1.5">{ev.instructions}</span>}
										</>
									) : ev.type === "device_code" ? (
										<>
											Code <code className="code-chip">{ev.userCode}</code> at{" "}
											<a href={ev.verificationUri} target="_blank" rel="noreferrer" className="text-accent underline">
												{ev.verificationUri}
											</a>
										</>
									) : ev.type === "info" || ev.type === "progress" || ev.type === "error" ? (
										<span>{ev.message}</span>
									) : ev.type === "complete" ? (
										<span className="text-green">Authenticated {ev.providerId} ({ev.authType}).</span>
									) : (
										<span>Cancelled{ev.reason ? `: ${ev.reason}` : "."}</span>
									)}
								</li>
							))}
						</ul>
					)}
					{login.prompt && (
						<form
							className="mt-2.5 flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								void respondPrompt(false);
							}}
							data-models-login-prompt={login.prompt.promptId}
						>
							<label className="w-full text-[12px] font-medium text-ink">{login.prompt.spec.message}</label>
							{login.prompt.spec.type === "select" ? (
								<select
									value={promptValue}
									onChange={(event) => setPromptValue(event.target.value)}
									className="h-8 rounded-sm border border-line-strong bg-page px-2 text-[12.5px]"
								>
									<option value="">Choose…</option>
									{login.prompt.spec.options.map((opt) => (
										<option key={opt.id} value={opt.id}>
											{opt.label}
										</option>
									))}
								</select>
							) : (
								<input
									type={login.prompt.spec.type === "secret" ? "password" : "text"}
									value={promptValue}
									onChange={(event) => setPromptValue(event.target.value)}
									placeholder={login.prompt.spec.placeholder ?? "Enter response…"}
									className="h-8 min-w-[200px] flex-1 rounded-sm border border-line-strong bg-page px-2.5 text-[12.5px]"
								/>
							)}
							<button type="submit" className={cx(BUTTON.primary, "h-8 px-3 text-[12px]")} disabled={busy}>
								Submit
							</button>
							<button type="button" className={cx(BUTTON.secondary, "h-8 px-2.5 text-[12px]")} disabled={busy} onClick={() => void respondPrompt(true)}>
								Cancel prompt
							</button>
						</form>
					)}
				</div>
			)}

			{showMagpie && (
				<div className="mt-3 border-y border-line bg-sidebar/45 px-3 py-3 text-[12.5px]" data-magpie-sync-form="">
					<div className="font-medium text-ink">Push Direct API Key to {nodeName}</div>
					<p className="mt-0.5 text-[11.5px] text-muted">
						Pushes freshly entered credentials directly to this node only; existing credentials on disk are never read back or exported.
					</p>
					<div className="mt-2 grid gap-2 sm:grid-cols-3">
						<input
							value={magpieProvider}
							onChange={(event) => setMagpieProvider(event.target.value)}
							placeholder="Provider (e.g. magpie)"
							aria-label="Magpie provider"
							className="h-8 rounded-[4px] border border-line-strong bg-page px-2 text-[12.5px] outline-none focus:border-accent"
						/>
						<input
							type="password"
							value={magpieApiKey}
							onChange={(event) => setMagpieApiKey(event.target.value)}
							placeholder="Fresh API key / token"
							aria-label="Magpie API key"
							className="h-8 rounded-[4px] border border-line-strong bg-page px-2 text-[12.5px] outline-none focus:border-accent"
						/>
						<input
							value={magpieBaseUrl}
							onChange={(event) => setMagpieBaseUrl(event.target.value)}
							placeholder="Optional base URL"
							aria-label="Magpie base URL"
							className="h-8 rounded-[4px] border border-line-strong bg-page px-2 text-[12.5px] outline-none focus:border-accent"
						/>
					</div>
					<div className="mt-2 flex items-center gap-2">
						<button type="button" className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")} disabled={busy || !magpieApiKey.trim()} onClick={() => void syncMagpie()} data-magpie-sync-submit="">
							Push credential
						</button>
						{magpieResult && <span className="text-[12px] text-green">{magpieResult}</span>}
					</div>
				</div>
			)}

			<div className="mt-3 border-t border-line">
				{loading ? (
					<div className="py-3 text-[12.5px] text-muted">Loading providers…</div>
				) : providers.length === 0 ? (
					<div className="py-3 text-[12.5px] text-muted">No model providers reported by this node.</div>
				) : (
					providers.map((item) => {
						const defaultAuth: ModelAuthType = item.authTypes.includes("oauth") ? "oauth" : (item.authTypes[0] ?? "api_key");
						return (
							<div key={item.providerId} className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-1 py-2 text-[12.5px] hover:bg-hover/60" data-model-provider={item.providerId}>
								<div className="min-w-0">
									<div className="flex items-center gap-2">
										<span className="font-medium text-ink">{item.name || item.providerId}</span>
										<Pill tone={item.configured ? "green" : "neutral"}>{item.configured ? "Configured" : "Not configured"}</Pill>
										{item.activeType && <span className="text-[11px] text-muted">{item.activeType}</span>}
									</div>
									{item.models && item.models.length > 0 && (
										<div className="mt-0.5 font-mono text-[11px] text-muted">
											{item.models
												.slice(0, 3)
												.map((m) => m.id)
												.join(", ")}
										</div>
									)}
								</div>
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										className={cx(BUTTON.secondary, "h-7 px-2.5 text-[12px]")}
										disabled={busy || login?.status === "running"}
										onClick={() => void startLogin(item.providerId, defaultAuth)}
										data-provider-login={item.providerId}
									>
										{item.configured ? "Re-authenticate" : "Sign in"}
									</button>
									{item.configured && (
										<button
											type="button"
											className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
											disabled={busy}
											onClick={() => void logoutProvider(item.providerId)}
											data-provider-logout={item.providerId}
										>
											Log out
										</button>
									)}
								</div>
							</div>
						);
					})
				)}
			</div>
		</section>
	);
}
