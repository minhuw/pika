import { useCallback, useEffect, useState } from "react";
import { BUTTON, Callout, cx, Pill } from "../components/ui";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui-shadcn/select";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import { displayFingerprint, type ClientKey, type ClientRole, type PendingClient } from "./contract";

const CLIENT_ROLE_ITEMS: readonly { value: ClientRole; label: string }[] = [
	{ value: "member", label: "member" },
	{ value: "admin", label: "admin" },
];

export interface NodeClientsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
}

/**
 * RFC-004 Phase 3 `admin` client approval UI (`clients.list`, `clients.allow` with `admin | member`, `clients.remove`).
 */
export function NodeClientsPanel({ nodeId, nodeName, client, clientRole }: NodeClientsPanelProps) {
	const [allowed, setAllowed] = useState<ClientKey[]>([]);
	const [pending, setPending] = useState<PendingClient[]>([]);
	const [roles, setRoles] = useState<Record<string, ClientRole>>({});
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [errorReqId, setErrorReqId] = useState<string | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		setErrorReqId(null);
		try {
			const res = await client.listClients(nodeId);
			setAllowed(res.clients);
			setPending(res.pending);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setLoading(false);
		}
	}, [client, nodeId]);

	useEffect(() => {
		void load();
	}, [load]);

	const allow = async (entry: PendingClient) => {
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		const role = roles[entry.fingerprint] ?? "member";
		try {
			await client.allowClient(nodeId, { fingerprint: entry.fingerprint, role, label: entry.label });
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const remove = async (fingerprint: string) => {
		setBusy(true);
		setError(null);
		setErrorReqId(null);
		try {
			await client.removeClient(nodeId, fingerprint);
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			setErrorReqId(cause instanceof NodeRequestError && cause.requestId ? cause.requestId : null);
		} finally {
			setBusy(false);
		}
	};

	const isAdmin = clientRole === "admin";

	return (
		<section className="rounded-md border border-line bg-raised p-4" data-node-clients-panel={nodeId}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h3 className="text-[14px] font-semibold">Allowed Clients · {nodeName}</h3>
					<p className="text-[12px] text-muted">
						Only <code className="code-chip">admin</code> clients can approve new browsers, control DesktopTab, or read diagnostic log tails.
					</p>
				</div>
				<div className="flex items-center gap-2">
					{clientRole && <Pill tone={isAdmin ? "accent" : "neutral"}>Your role: {clientRole}</Pill>}
					<button type="button" className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")} disabled={loading} onClick={() => void load()}>
						Refresh
					</button>
				</div>
			</div>

			{error && (
				<div className="mt-3">
					<Callout tone="red">
						{error}
						{errorReqId && (
							<span className="ml-2 font-mono text-[11px]" data-clients-error-req-id={errorReqId}>
								Request ID: {errorReqId}
							</span>
						)}
					</Callout>
				</div>
			)}

			{loading && allowed.length === 0 && pending.length === 0 ? (
				<div className="mt-3 text-[12.5px] text-muted">Loading clients…</div>
			) : (
				<div className="mt-3 space-y-4">
					{pending.length > 0 && (
						<div data-pending-clients="">
							<h4 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">Pending Approval ({pending.length})</h4>
							<div className="space-y-1.5">
								{pending.map((entry) => (
									<div key={entry.fingerprint} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-yellow/40 bg-page px-3 py-2 text-[12.5px]" data-pending-client={entry.fingerprint}>
										<div className="min-w-0">
											<div className="font-medium text-ink">{entry.label}</div>
											<div className="font-mono text-[11px] text-muted">{displayFingerprint(entry.fingerprint)}</div>
										</div>
										<div className="flex items-center gap-2">
											<Select
												items={CLIENT_ROLE_ITEMS}
												value={roles[entry.fingerprint] ?? "member"}
												onValueChange={(next) => {
													if (next) setRoles((prev) => ({ ...prev, [entry.fingerprint]: next }));
												}}
												disabled={!isAdmin || busy}
											>
												<SelectTrigger
													size="sm"
													aria-label={`Role for ${entry.label}`}
													className="w-auto min-w-[96px]"
													data-pending-role={entry.fingerprint}
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{CLIENT_ROLE_ITEMS.map((opt) => (
														<SelectItem key={opt.value} value={opt.value}>
															{opt.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<button
												type="button"
												className={cx(BUTTON.primary, "h-7 px-2.5 text-[12px]")}
												disabled={!isAdmin || busy}
												onClick={() => void allow(entry)}
												data-allow-client={entry.fingerprint}
											>
												Approve
											</button>
										</div>
									</div>
								))}
							</div>
						</div>
					)}

					<div data-allowed-clients="">
						<h4 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">Allowed ({allowed.length})</h4>
						{allowed.length === 0 ? (
							<div className="text-[12.5px] text-muted">No allowed clients listed.</div>
						) : (
							<div className="space-y-1.5">
								{allowed.map((entry) => (
									<div key={entry.fingerprint} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-page px-3 py-2 text-[12.5px]" data-allowed-client={entry.fingerprint}>
										<div className="min-w-0">
											<div className="flex items-center gap-2">
												<span className="font-medium text-ink">{entry.label}</span>
												<Pill tone={entry.role === "admin" ? "accent" : "neutral"}>{entry.role}</Pill>
											</div>
											<div className="font-mono text-[11px] text-muted">{displayFingerprint(entry.fingerprint)}</div>
										</div>
										{isAdmin && (
											<button
												type="button"
												className={cx(BUTTON.quiet, "h-7 px-2 text-[12px] text-red")}
												disabled={busy}
												onClick={() => void remove(entry.fingerprint)}
												data-remove-client={entry.fingerprint}
											>
												Remove
											</button>
										)}
									</div>
								))}
							</div>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
