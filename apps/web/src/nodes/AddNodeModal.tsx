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
	serverUrl: string;
	onClose: () => void;
}

/**
 * "Add Node" modal: mints a single-use join ticket (`POST /api/v1/nodes/join-tickets`)
 * and locally appends `.${sha256_hex(adminSpki)}` so the enrolling node verifies this client's E2E key.
 */
export function AddNodeModal({ adminSpki, adminSpkiBytes, serverUrl, onClose }: AddNodeModalProps) {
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
	const { copied: copiedInstall, copy: copyInstall } = useCopyFeedback();
	const { copied: copiedJoin, copy: copyJoin } = useCopyFeedback();

	const cleanServerUrl = serverUrl.trim().replace(/\/+$/, "");
	const webNodesUrl = /^https?:\/\//i.test(cleanServerUrl) ? `${cleanServerUrl}/settings/nodes` : undefined;

	const mint = async () => {
		setBusy(true);
		setError(null);
		setForbidden(false);
		try {
			const label = desktopBridge
				? "Pika Desktop"
				: typeof navigator !== "undefined"
					? shortUserAgent(navigator.userAgent).slice(0, 64)
					: "Browser";
			const res = await api.createJoinTicket({
				...(name.trim() ? { name: name.trim() } : {}),
				...(adminSpki
					? {
							adminClient: {
								publicKey: adminSpki,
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
				setError("This server version requires signing in on the web to create a join ticket.");
			} else {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			setBusy(false);
		}
	};

	const installCommand = "curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash";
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
							Generate a one-time join ticket valid for 10 minutes. Run <code className="code-chip">pika-node join</code> on the machine you want to add and paste the ticket when prompted.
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
								This device&apos;s E2E key is still initializing. Open Workspace once so the ticket automatically approves this device.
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
								{busy ? "Generating…" : "Generate Join Ticket"}
							</button>
						</div>
					</form>
				) : (
					<div className="space-y-3" data-join-ticket-result="">
						<div>
							<div className="mb-1 text-[12px] text-muted">1. Install pika-node (first time on this Linux or macOS machine)</div>
							<div className="flex items-stretch rounded-sm border border-line bg-code">
								<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-[12px] select-all" data-install-command="">
									{installCommand}
								</code>
								<button
									type="button"
									className="shrink-0 border-l border-line px-3 text-[12px] text-muted hover:text-ink"
									onClick={() => void copyInstall(installCommand)}
									data-copy-install-command=""
								>
									{copiedInstall ? "Copied" : "Copy"}
								</button>
							</div>
						</div>
						<div>
							<div className="mb-1 text-[12px] text-muted">
								2. Run this command and paste the ticket when prompted (installs the background service and starts the node automatically)
							</div>
							<div className="flex items-stretch rounded-sm border border-line bg-code">
								<code className="min-w-0 flex-1 overflow-x-auto px-3 py-2 font-mono text-[12px] select-all" data-join-command="">
									{joinCommand}
								</code>
								<button
									type="button"
									className="shrink-0 border-l border-line px-3 text-[12px] text-muted hover:text-ink"
									onClick={() => void copyJoin(joinCommand)}
									data-copy-join-command=""
								>
									{copiedJoin ? "Copied" : "Copy"}
								</button>
							</div>
						</div>
						<div>
							<div className="mb-1 text-[12px] text-muted">One-time join ticket</div>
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
							{expiresAt && <div className="mt-1 text-[12px] text-muted">Expires at {expiresAt}</div>}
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
