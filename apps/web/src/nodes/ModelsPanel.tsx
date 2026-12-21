import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../components/icons";
import { Callout, cx } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import { Input } from "../components/ui-shadcn/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui-shadcn/select";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import type { ModelAuthType, ModelLoginEventPayload, ModelLoginPromptSpec, ModelProviderStatus } from "./contract";

export interface ModelsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	/** Invoked whenever provider credentials change (login completes or logout). */
	onChanged?: () => void;
	/** When true, omits the outer section title (e.g. when embedded inside Settings or Node detail). */
	embedded?: boolean;
	/** Optional toast feedback callback. */
	onFeedback?: (message: string) => void;
}

interface LoginProgressState {
	loginId: string;
	providerId: string;
	status: "running" | "complete" | "error" | "cancelled";
	events: ModelLoginEventPayload[];
	prompt?: { promptId: string; spec: ModelLoginPromptSpec };
}

/**
 * Per-node cancelable Direct Providers panel (`models.*` over E2E encrypted RPC).
 * Fleet-wide Magpie gateway configuration lives in `MagpieSettingsSection`.
 */
export function ModelsPanel({ nodeId, nodeName, client, onChanged, embedded = false, onFeedback }: ModelsPanelProps) {
	const onChangedRef = useRef(onChanged);
	onChangedRef.current = onChanged;
	const onFeedbackRef = useRef(onFeedback);
	onFeedbackRef.current = onFeedback;
	const [providers, setProviders] = useState<ModelProviderStatus[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [errorReqId, setErrorReqId] = useState<string | null>(null);
	const [login, setLogin] = useState<LoginProgressState | null>(null);
	const [promptValue, setPromptValue] = useState("");
	const [busy, setBusy] = useState(false);
	const promptInputId = useId();
	const promptSelectItems = useMemo(
		() =>
			login?.prompt?.spec.type === "select"
				? [{ value: "", label: "Choose…" }, ...login.prompt.spec.options.map((opt) => ({ value: opt.id, label: opt.label }))]
				: [],
		[login?.prompt?.spec],
	);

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
					onFeedbackRef.current?.(`Authenticated ${payload.providerId} on ${nodeName}`);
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
	}, [client, nodeId, nodeName, loadStatus]);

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
			onFeedbackRef.current?.(`Logged out ${providerId} on ${nodeName}`);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className={cx(embedded ? "space-y-2.5" : "border-t border-line pt-4")} data-models-panel={nodeId}>
			{!embedded && (
				<div className="flex items-center justify-between gap-2">
					<div>
						<h3 className="text-[14px] font-semibold text-ink">Direct providers · {nodeName}</h3>
						<p className="text-[12px] text-muted">Local OAuth or API-key credentials stored on this node over E2E RPC.</p>
					</div>
					<button
						type="button"
						disabled={loading}
						onClick={() => void loadStatus()}
						title="Refresh providers"
						aria-label="Refresh providers"
						className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
					>
						<Icon name="refresh" size={13} />
					</button>
				</div>
			)}

			{error && (
				<Callout tone="red">
					<span className="text-[12px]">{error}</span>
					{errorReqId && (
						<span className="ml-2 font-mono text-[11px] text-muted" data-models-error-req-id={errorReqId}>
							Request ID: {errorReqId}
						</span>
					)}
				</Callout>
			)}

			{login && (
				<div data-models-login-flow={login.loginId}>
					<Callout
						tone={login.status === "error" ? "red" : login.status === "complete" ? "green" : "neutral"}
						title={
							<div className="flex items-center justify-between gap-2">
								<span className="text-[12px] font-medium text-ink">
									Login: {login.providerId} · <span className="capitalize">{login.status}</span>
								</span>
								{login.status === "running" ? (
									<Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void cancelLogin()} data-models-login-cancel="">
										Cancel
									</Button>
								) : (
									<Button type="button" variant="ghost" size="sm" onClick={() => setLogin(null)}>
										Dismiss
									</Button>
								)}
							</div>
						}
					>
						{login.events.length > 0 && (
							<ul className="mt-1 space-y-1 text-[12px]">
								{login.events.map((ev, index) => (
									<li key={index} className="text-muted">
										{ev.type === "auth_url" ? (
											<>
												<a href={ev.url} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">
													{ev.url}
												</a>
												{ev.instructions && <span className="ml-1.5">{ev.instructions}</span>}
											</>
										) : ev.type === "device_code" ? (
											<>
												Code <code className="code-chip">{ev.userCode}</code> at{" "}
												<a href={ev.verificationUri} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">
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
								<label htmlFor={promptInputId} className="w-full text-[12px] font-medium text-ink">
									{login.prompt.spec.message}
								</label>
								{login.prompt.spec.type === "select" ? (
									<Select items={promptSelectItems} value={promptValue} onValueChange={(next) => setPromptValue(next ?? "")}>
										<SelectTrigger
											id={promptInputId}
											size="sm"
											aria-label={login.prompt.spec.message}
											className="w-auto min-w-[180px]"
										>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="">Choose…</SelectItem>
											{login.prompt.spec.options.map((opt) => (
												<SelectItem key={opt.id} value={opt.id}>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								) : (
									<Input
										id={promptInputId}
										type={login.prompt.spec.type === "secret" ? "password" : "text"}
										value={promptValue}
										onChange={(event) => setPromptValue(event.target.value)}
										placeholder={login.prompt.spec.placeholder ?? "Enter response…"}
										className="min-w-[180px] flex-1"
									/>
								)}
								<Button type="submit" disabled={busy}>
									Submit
								</Button>
								<Button type="button" variant="outline" disabled={busy} onClick={() => void respondPrompt(true)}>
									Cancel
								</Button>
							</form>
						)}
					</Callout>
				</div>
			)}

			<div className="border-t border-line">
				{loading ? (
					<div className="py-3 text-[12px] text-muted">Loading providers…</div>
				) : providers.length === 0 ? (
					<div className="py-3 text-[12px] text-muted">No model providers reported by this node.</div>
				) : (
					providers.map((item) => {
						const defaultAuth: ModelAuthType = item.authTypes.includes("oauth") ? "oauth" : (item.authTypes[0] ?? "api_key");
						return (
							<div
								key={item.providerId}
								data-model-provider={item.providerId}
								className="flex items-center justify-between gap-3 border-b border-line py-2.5 text-[13px]"
							>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										<span
											className={cx("size-1.5 shrink-0 rounded-full", item.configured ? "bg-green" : "bg-subtle/45")}
											title={item.configured ? "Connected" : "Not configured"}
										/>
										<span className="truncate font-medium text-ink">{item.name || item.providerId}</span>
										{item.configured && item.activeType && (
											<span
												className="inline-flex items-center text-subtle"
												title={`Authenticated via ${item.activeType}`}
											>
												<Icon name={item.activeType === "oauth" ? "shield" : "key"} size={12} />
											</span>
										)}
									</div>
									{item.models && item.models.length > 0 && (
										<div className="mt-0.5 truncate pl-3.5 font-mono text-[11px] text-subtle">
											{item.models
												.slice(0, 4)
												.map((m) => m.id)
												.join(", ")}
										</div>
									)}
								</div>
								<div className="flex shrink-0 items-center gap-1">
									{item.configured ? (
										<>
											<button
												type="button"
												disabled={busy || login?.status === "running"}
												onClick={() => void startLogin(item.providerId, defaultAuth)}
												title={`Re-authenticate ${item.name || item.providerId}`}
												aria-label={`Re-authenticate ${item.name || item.providerId}`}
												data-provider-login={item.providerId}
												className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-50"
											>
												<Icon name="refresh" size={13} />
											</button>
											<button
												type="button"
												disabled={busy}
												onClick={() => void logoutProvider(item.providerId)}
												title={`Log out ${item.name || item.providerId}`}
												aria-label={`Log out ${item.name || item.providerId}`}
												data-provider-logout={item.providerId}
												className="inline-flex size-6 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-red-soft hover:text-red disabled:opacity-50"
											>
												<Icon name="signOut" size={13} />
											</button>
										</>
									) : (
										<Button
											type="button"
											variant="outline"
											disabled={busy || login?.status === "running"}
											onClick={() => void startLogin(item.providerId, defaultAuth)}
											data-provider-login={item.providerId}
										>
											<Icon name="logIn" size={13} />
											<span>Sign in</span>
										</Button>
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
