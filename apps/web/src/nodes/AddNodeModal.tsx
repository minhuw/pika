import { useState } from "react";
import { BUTTON, Callout, cx, Dialog } from "../components/ui";
import { ApiError, useApi } from "../lib/api";
import { useCopyFeedback } from "../lib/clipboard";
import { getDesktopBridge, useDesktop } from "../lib/desktop";
import { shortUserAgent } from "../lib/devices";
import { Sha256 } from "./sha256";

/**
 * Locally computes `pkt_<secret>.<sha256_hex(adminSpki)>` on the client so the node never trusts
 * hub-supplied `adminClient` payloads without matching the pinned SHA-256 suffix.
 */
export function buildPinnedJoinTicket(rawTicket: string, adminSpkiBytes: Uint8Array): string {
	const digest = new Sha256().update(adminSpkiBytes).hex();
	return `${rawTicket}.${digest}`;
}

export interface AddNodeModalProps {
	adminSpki?: string;
	adminSpkiBytes?: Uint8Array;
	adminFingerprint?: string;
	serverUrl: string;
	onClose: () => void;
}

/**
 * RFC-004 Phase 3 "Add Node" modal: mints cookie-authenticated `POST /api/v1/nodes/join-tickets`
 * and locally appends `.${sha256_hex(adminSpki)}` to the displayed/copied ticket string.
 */
export function AddNodeModal({ adminSpki, adminSpkiBytes, adminFingerprint, serverUrl, onClose }: AddNodeModalProps) {
	const api = useApi();
	const desktop = useDesktop();
	const desktopBridge = desktop.bridge ?? getDesktopBridge();
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [forbidden, setForbidden] = useState(false);
	const [pinnedTicket, setPinnedTicket] = useState<string | null>(null);
	const [expiresAt, setExpiresAt] = useState<string | null>(null);
	const { copied, copy } = useCopyFeedback();

	const cleanServerUrl = serverUrl.trim().replace(/\/+$/, "");
	const webNodesUrl = /^https?:\/\//i.test(cleanServerUrl) ? `${cleanServerUrl}/nodes` : undefined;

	const mint = async () => {
		setBusy(true);
		setError(null);
		setForbidden(false);
		try {
			const label = typeof navigator !== "undefined" ? shortUserAgent(navigator.userAgent).slice(0, 64) : "Browser admin";
			const res = await api.createJoinTicket({
				...(name.trim() ? { name: name.trim() } : {}),
				...(adminSpki
					? {
							adminClient: {
								spki: adminSpki,
								publicKey: adminSpki,
								...(adminFingerprint ? { fingerprint: adminFingerprint } : {}),
								label,
							},
						}
					: {}),
			});
			const fullTicket = adminSpkiBytes ? buildPinnedJoinTicket(res.ticket, adminSpkiBytes) : res.ticket;
			setPinnedTicket(fullTicket);
			setExpiresAt(res.expiresAt);
		} catch (cause) {
			if (cause instanceof ApiError && cause.status === 403) {
				setForbidden(true);
				setError("Minting a join ticket requires interactive browser sign-in (cookie auth; Bearer pko_ tokens are not allowed).");
			} else {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			setBusy(false);
		}
	};

	const joinCommand = `pika-node join ${serverUrl}`;

	return (
		<Dialog title="Add Node" onCancel={onClose} label="Add Node">
			<div className="mt-3 space-y-3 text-[13px]" data-add-node-modal="">
				{!pinnedTicket ? (
					<form
						className="space-y-3"
						onSubmit={(event) => {
							event.preventDefault();
							void mint();
						}}
					>
						<p className="text-muted">
							Mint a short-lived single-use <code className="code-chip">pkt_</code> join ticket. Your browser&apos;s admin key SHA-256 digest is pinned locally to the ticket so the node verifies it end-to-end.
						</p>
						<div>
							<label htmlFor="add-node-name" className="block text-[12px] text-muted">
								Optional node name
							</label>
							<input
								id="add-node-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder="e.g. build-box-1"
								spellCheck={false}
								className="mt-1 h-7 w-full rounded-[4px] border border-line-strong bg-raised px-2.5 text-[13px] outline-none focus:border-accent focus:shadow-[0_0_0_2px_var(--color-accent-soft)]"
							/>
						</div>
						{!adminSpkiBytes && (
							<Callout tone="yellow">
								This browser&apos;s E2E key is still initializing; connect Workspace once to pin your admin key hash into the join ticket.
							</Callout>
						)}
						{error && (
							<Callout tone="red">
								<div>{error}</div>
								{forbidden && desktopBridge && webNodesUrl && (
									<button
										type="button"
										onClick={() => void desktopBridge.openExternal(webNodesUrl)}
										className={cx(BUTTON.secondary, "mt-2 h-7 px-2.5 text-[12px]")}
										data-add-node-open-browser=""
									>
										Open Web Hub in Browser ↗
									</button>
								)}
							</Callout>
						)}
						<div className="flex justify-end gap-2 pt-2">
							<button type="button" className={BUTTON.secondary} onClick={onClose}>
								Cancel
							</button>
							<button type="submit" className={BUTTON.primary} disabled={busy} data-mint-join-ticket="">
								{busy ? "Minting…" : "Generate Join Ticket"}
							</button>
						</div>
					</form>
				) : (
					<div className="space-y-3" data-join-ticket-result="">
						<p className="text-muted">
							Run the command below on the target machine and paste the join ticket when prompted (never pass the ticket as a CLI argument):
						</p>
						<div className="rounded-sm border border-line bg-code px-3 py-2 font-mono text-[12.5px] select-all" data-join-command="">
							{joinCommand}
						</div>
						<div>
							<div className="mb-1 text-[12px] text-muted">Join ticket (pinned with local admin SPKI SHA-256)</div>
							<div className="flex items-stretch rounded-sm border border-line bg-code">
								<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-[12px] break-all select-all" data-pinned-join-ticket="">
									{pinnedTicket}
								</code>
								<button
									type="button"
									className="shrink-0 border-l border-line px-3 text-[12px] text-muted hover:text-ink"
									onClick={() => void copy(pinnedTicket)}
									data-copy-join-ticket=""
								>
									{copied ? "Copied" : "Copy"}
								</button>
							</div>
							{expiresAt && <div className="mt-1 text-[11.5px] text-muted">Expires at {expiresAt}</div>}
						</div>
						<div className="flex justify-end pt-2">
							<button type="button" className={BUTTON.primary} onClick={onClose}>
								Done
							</button>
						</div>
					</div>
				)}
			</div>
		</Dialog>
	);
}
