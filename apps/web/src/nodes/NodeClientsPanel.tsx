import { useCallback, useEffect, useState } from "react";
import { BUTTON, Callout, cx } from "../components/ui";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import { displayFingerprint, type ClientKey, type ClientRole, type PendingClient } from "./contract";

export interface NodeClientsPanelProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
}

/**
 * Node E2E client allowlist management UI (`clients.list`, `clients.allow`, `clients.remove`).
 * Approves pending devices with unified full access (`role: "admin"` on the wire for N/N-1 compatibility).
 */
export function NodeClientsPanel({ nodeId, nodeName, client, clientRole }: NodeClientsPanelProps) {
	const [allowed, setAllowed] = useState<ClientKey[]>([]);
	const [pending, setPending] = useState<PendingClient[]>([]);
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
		try {
			await client.allowClient(nodeId, { fingerprint: entry.fingerprint, role: "admin", label: entry.label });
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

	// Unified daemons report `role: "admin"` for every allowlisted client; only N-1 daemons may report `"member"`.
	const canManage = clientRole !== "member";

	return (
		<section className="rounded-md border border-line bg-raised p-4" data-node-clients-panel={nodeId}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h3 className="text-[14px] font-semibold">Allowed Clients · {nodeName}</h3>
					<p className="text-[12px] text-muted">
						Approved devices connect end-to-end to this node. Approve new devices below or revoke access at any time.
					</p>
				</div>
				<div className="flex items-center gap-2">
					<button type="button" className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")} disabled={loading} onClick={() => void load()}>
						Refresh
					</button>
				</div>
			</div>

			{!canManage && (
				<div className="mt-3">
					<Callout tone="neutral">
						This node is running an older daemon where this device cannot manage other clients. Approve devices from an admin client or upgrade <code className="code-chip">pika-node</code>.
					</Callout>
				</div>
			)}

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
				<div className="mt-3 text-[12px] text-muted">Loading clients…</div>
			) : (
				<div className="mt-3 space-y-4">
					{pending.length > 0 && (
						<div data-pending-clients="">
							<h4 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">Pending Approval ({pending.length})</h4>
							<div className="space-y-1.5">
								{pending.map((entry) => (
									<div key={entry.fingerprint} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-yellow/40 bg-page px-3 py-2 text-[13px]" data-pending-client={entry.fingerprint}>
										<div className="min-w-0">
											<div className="font-medium text-ink">{entry.label}</div>
											<div className="font-mono text-[11px] text-muted">{displayFingerprint(entry.fingerprint)}</div>
										</div>
										<div className="flex items-center gap-2">
											<button
												type="button"
												className={cx(BUTTON.primary, "h-7 px-2.5 text-[12px]")}
												disabled={!canManage || busy}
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
							<div className="text-[12px] text-muted">No allowed clients listed.</div>
						) : (
							<div className="space-y-1.5">
								{allowed.map((entry) => (
									<div key={entry.fingerprint} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-page px-3 py-2 text-[13px]" data-allowed-client={entry.fingerprint}>
										<div className="min-w-0">
											<div className="font-medium text-ink">{entry.label}</div>
											<div className="font-mono text-[11px] text-muted">{displayFingerprint(entry.fingerprint)}</div>
										</div>
										{canManage && (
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
