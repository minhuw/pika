import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, useApi } from "../../lib/api";
import { formatDateTime, formatRelative } from "../../lib/format";
import type { ConnectedApp } from "../../lib/types";
import { Icon } from "../icons";
import { ActionRow, Badge, Button, Callout, ConfirmDialog, EmptyState, ErrorState, RowList, Section, SkeletonLines } from "../ui";

export const CONNECTED_APPS_KEY = ["connected-apps"] as const;

export interface ConnectedAppsSectionProps {
	onFeedback?: (message: string) => void;
}

export function ConnectedAppsSection({ onFeedback }: ConnectedAppsSectionProps = {}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [confirm, setConfirm] = useState<ConnectedApp | null>(null);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ tone: "green" | "red"; text: string } | null>(null);

	const apps = useQuery({
		queryKey: CONNECTED_APPS_KEY,
		queryFn: async (): Promise<{ items: ConnectedApp[]; restricted: boolean }> => {
			try {
				const res = await api.connectedApps();
				return { items: res.items, restricted: false };
			} catch (cause) {
				if (cause instanceof ApiError && cause.status === 403) return { items: [], restricted: true };
				throw cause;
			}
		},
		retry: false,
	});

	const items = apps.data?.items ?? [];
	const restricted = apps.data?.restricted === true;
	const refreshError =
		apps.isError && apps.data && !restricted
			? apps.error instanceof Error && apps.error.message
				? `Could not refresh: ${apps.error.message}`
				: "Could not refresh."
			: null;

	const revoke = async (app: ConnectedApp) => {
		setBusy(true);
		try {
			await api.revokeConnectedApp(app.id);
		} catch (cause) {
			setBusy(false);
			setConfirm(null);
			if (!(cause instanceof ApiError && cause.status === 401)) {
				const msg = cause instanceof Error ? cause.message : String(cause);
				setNotice({ tone: "red", text: `Could not revoke ${app.name}: ${msg}` });
			}
			return;
		}
		setBusy(false);
		setConfirm(null);
		const msg = `Revoked ${app.name}.`;
		setNotice({ tone: "green", text: msg });
		onFeedback?.(msg);
		void queryClient.invalidateQueries({ queryKey: CONNECTED_APPS_KEY });
	};

	return (
		<Section
			title="Connected apps"
			data-connected-apps-section=""
			actions={
				<Button
					type="button"
					variant="ghost"
					size="xs"
					aria-label="Refresh connected apps"
					disabled={apps.isFetching}
					onClick={() => void apps.refetch()}
				>
					<Icon name="refresh" size={14} />
					<span>Refresh</span>
				</Button>
			}
		>
			{notice && (
				<div className="mb-3">
					<Callout tone={notice.tone}>
						<span className="text-meta">{notice.text}</span>
					</Callout>
				</div>
			)}

			{refreshError && (
				<div className="mb-3" data-connected-apps-refresh-error="">
					<Callout tone="red">
						<span className="text-meta">{refreshError}</span>
					</Callout>
				</div>
			)}

			{apps.isPending ? (
				<SkeletonLines lines={2} />
			) : apps.isError && !apps.data ? (
				<ErrorState error={apps.error} onRetry={() => void apps.refetch()} />
			) : restricted ? (
				<div data-connected-apps-token-notice="">
					<Callout tone="neutral">
						<p className="text-meta text-muted">Connected apps require interactive browser sign-in.</p>
					</Callout>
				</div>
			) : items.length === 0 ? (
				<EmptyState title="No connected apps" />
			) : (
				<RowList as="ul" topBorder data-connected-apps="">
					{items.map((app) => {
						const created = formatDateTime(app.createdAt);
						const seen = app.lastSeenAt ? formatRelative(app.lastSeenAt) : "Never";
						return (
							<li key={app.id} data-connected-app={app.id}>
								<ActionRow
									leading={<Icon name={app.scope === "phone" ? "tablet" : "laptop"} size={16} className="text-subtle" />}
									title={app.name}
									meta={[
										app.scope === "phone" ? <Badge key="scope" variant="neutral">Phone</Badge> : null,
										<span key="created" className="tnum" title={`Created ${created}`}>
											Created {created}
										</span>,
										<span key="seen" className="tnum" title={app.lastSeenAt ? `Last seen ${formatDateTime(app.lastSeenAt)}` : undefined}>
											Last seen {seen}
										</span>,
									]}
									action={
										<Button
											type="button"
											variant="ghost"
											size="xs"
											aria-label={`Revoke ${app.name}`}
											data-revoke-connected-app={app.id}
											className="text-red hover:bg-red-soft hover:text-red"
											onClick={() => setConfirm(app)}
										>
											Revoke
										</Button>
									}
								/>
							</li>
						);
					})}
				</RowList>
			)}

			{confirm && (
				<ConfirmDialog
					title={`Revoke ${confirm.name}?`}
					confirmLabel="Revoke"
					busy={busy}
					label="revoke-connected-app"
					onConfirm={() => void revoke(confirm)}
					onCancel={() => setConfirm(null)}
				>
					<p>It will have to sign in again.</p>
				</ConfirmDialog>
			)}
		</Section>
	);
}
