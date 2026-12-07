import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, authModeOf, useApi } from "../../lib/api";
import { useDesktop } from "../../lib/desktop";
import { shortUserAgent } from "../../lib/devices";
import { formatDateTime, formatRelative } from "../../lib/format";
import type { BrowserSession } from "../../lib/types";
import { ME_KEY, SIGNED_OUT, useMe } from "../AuthGate";
import { Icon } from "../icons";
import { useSigningOut } from "../Layout";
import { Callout, ErrorState, Pill, SkeletonLines } from "../ui";
import { Button } from "../ui-shadcn/button";

export const BROWSER_SESSIONS_KEY = ["browser-sessions"] as const;

function isMobileOrTablet(ua: string): boolean {
	return /iPad|iPhone|Android|Mobile|Tablet/i.test(ua);
}

export interface AccountSessionsSectionProps {
	onSignOut?: () => void;
	onFeedback?: (message: string) => void;
}

export function AccountSessionsSection({ onSignOut, onFeedback }: AccountSessionsSectionProps = {}) {
	const api = useApi();
	const me = useMe();
	const desktop = useDesktop();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const { setSigningOut } = useSigningOut();
	const hasDesktopBridge = Boolean(desktop.bridge);
	const passwordAuth = authModeOf(me.data) === "password";

	const [confirmAll, setConfirmAll] = useState(false);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ tone: "green" | "red"; text: string } | null>(null);

	const sessions = useQuery({
		queryKey: BROWSER_SESSIONS_KEY,
		queryFn: async (): Promise<{ items: BrowserSession[]; restricted: boolean }> => {
			try {
				const res = await api.browserSessions();
				return { items: res.items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		enabled: passwordAuth,
		retry: false,
	});

	const items = sessions.data?.items ?? [];
	const restricted = sessions.data?.restricted === true;

	const signedOut = () => {
		queryClient.removeQueries();
		queryClient.setQueryData(ME_KEY, SIGNED_OUT);
		navigate("/login", { replace: true });
	};

	const signOutBrowser = async (session: BrowserSession) => {
		setBusy(true);
		if (session.current) setSigningOut(true);
		try {
			await api.deleteBrowserSession(session.id);
		} catch (cause) {
			setBusy(false);
			setSigningOut(false);
			if (!(cause instanceof ApiError && cause.status === 401)) {
				const msg = cause instanceof Error ? cause.message : String(cause);
				setNotice({ tone: "red", text: `Could not sign out that browser: ${msg}` });
			}
			return;
		}
		if (session.current) {
			signedOut();
			return;
		}
		setBusy(false);
		const label = shortUserAgent(session.userAgent);
		const msg = `Signed out ${label}.`;
		setNotice({ tone: "green", text: msg });
		onFeedback?.(msg);
		void queryClient.invalidateQueries({ queryKey: BROWSER_SESSIONS_KEY });
	};

	const signOutEverywhere = async () => {
		setBusy(true);
		setSigningOut(true);
		try {
			await api.revokeAllBrowserSessions();
			signedOut();
		} catch (cause) {
			setBusy(false);
			setSigningOut(false);
			setConfirmAll(false);
			if (!(cause instanceof ApiError && cause.status === 401)) {
				const msg = cause instanceof Error ? cause.message : String(cause);
				setNotice({ tone: "red", text: `Could not sign out everywhere: ${msg}` });
			}
		}
	};

	return (
		<div className="space-y-8" data-account-sessions-section="">
			{hasDesktopBridge && (
				<section aria-labelledby="desktop-pairing-title" data-desktop-pairing-section="">
					<h2 id="desktop-pairing-title" className="text-[14px] font-semibold text-ink">
						Desktop client pairing
					</h2>
					<p className="mt-0.5 text-[12px] text-muted">Connection and pairing details for this native desktop client.</p>

					{desktop.config?.storageWarning && (
						<div className="mt-3">
							<Callout tone="red" title="Credential storage warning">
								<p className="text-[12px]">{desktop.config.storageWarning}</p>
							</Callout>
						</div>
					)}

					<div className="mt-3 border-t border-line">
						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div className="min-w-0 flex-1">
								<div className="text-[13px] font-medium text-ink">Paired server</div>
								<div className="text-[12px] text-muted">Origin and base path this client syncs with.</div>
							</div>
							<span className="shrink-0 font-mono text-[12px] text-ink" data-desktop-server-origin="">
								{desktop.config?.origin
									? `${desktop.config.origin}${desktop.config.basePath && desktop.config.basePath !== "/" ? desktop.config.basePath : ""}`
									: "Not configured"}
							</span>
						</div>

						<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
							<div className="min-w-0 flex-1">
								<div className="text-[13px] font-medium text-ink">Client name</div>
								<div className="text-[12px] text-muted">Label shown in your paired devices allowlist.</div>
							</div>
							<span className="shrink-0 text-[12px] text-ink" data-desktop-client-name="">
								{desktop.config?.clientName || "pika Desktop"}
							</span>
						</div>

						{onSignOut && (
							<div className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
								<div className="min-w-0 flex-1">
									<div className="text-[13px] font-medium text-ink">Unpair desktop client</div>
									<div className="text-[12px] text-muted">Sign out and return to the server pairing screen.</div>
								</div>
								<Button type="button" variant="outline" onClick={onSignOut} data-desktop-sign-out="">
									<Icon name="signOut" size={13} />
									<span>Unpair</span>
								</Button>
							</div>
						)}
					</div>
				</section>
			)}

			{passwordAuth && (
				<section aria-labelledby="browser-sessions-title" data-browser-sessions-section="">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h2 id="browser-sessions-title" className="text-[14px] font-semibold text-ink">
								Browser sessions
							</h2>
							<p className="mt-0.5 text-[12px] text-muted">Active web logins signed in to your Pika server.</p>
						</div>
						{items.length > 0 && !restricted && !confirmAll && (
							<Button
								type="button"
								variant="ghost"
								onClick={() => setConfirmAll(true)}
								data-sign-out-everywhere=""
								className="text-red hover:bg-red-soft hover:text-red"
							>
								<Icon name="signOut" size={13} />
								<span>Sign out all</span>
							</Button>
						)}
					</div>

					{notice && (
						<div className="mt-3">
							<Callout tone={notice.tone}>
								<span className="text-[12px]">{notice.text}</span>
							</Callout>
						</div>
					)}

					{confirmAll && (
						<div className="mt-3" data-sign-out-everywhere-confirm="">
							<Callout tone="red" title="Sign out everywhere?">
								<p className="text-[12px] text-muted">
									Every browser signed in to Pika, this one included, will have to sign in again. Nodes keep running.
								</p>
								<div className="mt-2.5 flex items-center gap-1.5">
									<Button
										type="button"
										variant="destructive"
										disabled={busy}
										onClick={() => void signOutEverywhere()}
										data-confirm-sign-out-everywhere=""
									>
										{busy ? "Signing out…" : "Sign out everywhere"}
									</Button>
									<Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmAll(false)}>
										Cancel
									</Button>
								</div>
							</Callout>
						</div>
					)}

					{sessions.isPending ? (
						<div className="mt-3">
							<SkeletonLines lines={2} />
						</div>
					) : sessions.isError && !sessions.data ? (
						<div className="mt-3">
							<ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
						</div>
					) : restricted ? (
						<div className="mt-3" data-browser-sessions-token-notice="">
							<Callout tone="neutral">
								<p className="text-[12px] text-muted">
									Managing browser sessions requires interactive browser sign-in (cookie auth; desktop{" "}
									<code className="code-chip">pko_</code> tokens are excluded).
								</p>
							</Callout>
						</div>
					) : (
						<ul className="mt-3 border-t border-line" data-browser-sessions="">
							{items.map((session) => {
								const label = shortUserAgent(session.userAgent);
								const created = formatDateTime(session.createdAt);
								const lastSeenRel = formatRelative(session.lastSeenAt);
								const lastSeenFull = formatDateTime(session.lastSeenAt);
								return (
									<li
										key={session.id}
										data-browser-session={session.id}
										className="flex items-center justify-between gap-3 border-b border-line py-2.5"
									>
										<div className="flex min-w-0 flex-1 items-center gap-2.5">
											<Icon
												name={isMobileOrTablet(session.userAgent ?? "") ? "tablet" : "laptop"}
												size={15}
												className="shrink-0 text-subtle"
											/>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2">
													<span className="truncate text-[13px] font-medium text-ink" title={session.userAgent}>
														{label}
													</span>
													{session.current && <Pill tone="green">Current</Pill>}
												</div>
												<div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-subtle tnum">
													<span className="inline-flex items-center gap-1 font-mono" title="IP address">
														<Icon name="globe" size={11} />
														<span>{session.ip || "—"}</span>
													</span>
													<span className="inline-flex items-center gap-1" title={`Signed in ${created}`}>
														<Icon name="calendar" size={11} />
														<span>{created}</span>
													</span>
													<span className="inline-flex items-center gap-1" title={`Last active ${lastSeenFull}`}>
														<Icon name="clock" size={11} />
														<span>{lastSeenRel}</span>
													</span>
												</div>
											</div>
										</div>
										<button
											type="button"
											disabled={busy}
											onClick={() => void signOutBrowser(session)}
											title={session.current ? "Sign out this browser" : `Sign out ${label}`}
											aria-label={session.current ? "Sign out this browser" : `Sign out ${label}`}
											data-sign-out-browser={session.id}
											className="inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] text-muted transition-colors duration-[120ms] hover:bg-red-soft hover:text-red disabled:opacity-50"
										>
											<Icon name="signOut" size={14} />
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}
		</div>
	);
}
