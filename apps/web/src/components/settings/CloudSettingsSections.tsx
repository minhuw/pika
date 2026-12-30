import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug, Plus, ShieldAlert, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useApi } from "../../lib/api";
import {
	CLOUD_MCP_MAX_SERVERS,
	CloudApiClient,
	type CloudMcpServerInput,
	type CloudMcpServerView,
	type CloudMcpSettingsResponse,
	validateCloudHttpsOrigin,
} from "../../lib/cloud";
import { invalidateHealthCache, invalidateHealthOnDegradedStatus } from "../../lib/relay";
import { UI_ICON_STROKE } from "../icons";
import { useSettingsFooterSlot } from "../Layout";
import { Callout, cn, SkeletonLines, Switch } from "../ui";
import { Badge } from "../ui/badge";
import { Button, IconButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { SaveBar } from "../ui/save-bar";
import { Disclosure } from "../ui/section";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";

function cloneCustomHeaders(raw: Record<string, string> | undefined | null): Record<string, string> {
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

export const CLOUD_MCP_SETTINGS_KEY = ["settings", "cloud-mcp"] as const;

const LUCIDE = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

function useCloudApiClient(): CloudApiClient {
	const api = useApi();
	const queryClient = useQueryClient();
	return useMemo(
		() =>
			new CloudApiClient(api, {
				onDegradedStatus: (err) => {
					invalidateHealthOnDegradedStatus(queryClient, err);
				},
			}),
		[api, queryClient],
	);
}

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

// ---------------------------------------------------------------------------------------------------------------
// Remote Cloud MCP Servers (`vault:cloud_mcp`)

export type CloudMcpAllowedToolsMode = "all" | "allowlist";

export interface EditableCloudMcpServer {
	localKey: string;
	id: string;
	name: string;
	url: string;
	authToken: string;
	clearAuthToken: boolean;
	enabled: boolean;
	allowedToolsMode: CloudMcpAllowedToolsMode;
	allowedTools: string[];
	newAllowedTool: string;
	originalAllowedTools: string[] | undefined;
	allowedToolsTouched: boolean;
	originalUrl: string | null;
	hasAuthToken: boolean;
	tokenHint: string | null;
	originalHeaders: Record<string, string>;
	headersCleared: boolean;
	confirmHeadersForNewOrigin: boolean;
}

export function mapCloudMcpServerToEditable(s: CloudMcpServerView): EditableCloudMcpServer {
	const hasExplicitAllowlist = Array.isArray(s.allowedTools);
	return {
		localKey: `mcp:${s.id}`,
		id: s.id,
		name: s.name,
		url: s.url,
		authToken: "",
		clearAuthToken: false,
		enabled: s.enabled,
		allowedToolsMode: hasExplicitAllowlist ? "allowlist" : "all",
		allowedTools: hasExplicitAllowlist ? [...s.allowedTools!] : [],
		newAllowedTool: "",
		originalAllowedTools: hasExplicitAllowlist ? [...s.allowedTools!] : undefined,
		allowedToolsTouched: false,
		originalUrl: s.url,
		hasAuthToken: s.hasAuthToken,
		tokenHint: s.tokenHint,
		originalHeaders: cloneCustomHeaders(s.headers),
		headersCleared: false,
		confirmHeadersForNewOrigin: false,
	};
}

export function serializeCloudMcpServersForSave(
	rows: readonly EditableCloudMcpServer[],
): { ok: true; payload: CloudMcpServerInput[] } | { ok: false; error: string } {
	const seenIds = new Set<string>();
	const payload: CloudMcpServerInput[] = [];
	for (const row of rows) {
		const id = row.id.trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
			return { ok: false, error: `MCP server ID "${row.id || "(empty)"}" must match lowercase alphanumeric slug format.` };
		}
		if (seenIds.has(id)) {
			return { ok: false, error: `Duplicate MCP server ID "${id}".` };
		}
		seenIds.add(id);
		const validated = validateCloudHttpsOrigin(row.url, { allowPath: true, allowQuery: true });
		if (!validated.ok) {
			return { ok: false, error: `${row.name || id}: ${validated.error}` };
		}
		const prevNorm = row.originalUrl ? validateCloudHttpsOrigin(row.originalUrl, { allowPath: true, allowQuery: true }) : null;
		const originChanged = !prevNorm || !prevNorm.ok || prevNorm.origin !== validated.origin;
		const trimmedToken = row.authToken.trim();
		if (row.hasAuthToken && originChanged && !row.clearAuthToken && !trimmedToken) {
			return {
				ok: false,
				error: `${row.name || id}: MCP URL origin changed — enter a new auth token or clear the saved token.`,
			};
		}
		const headerKeys = Object.keys(row.originalHeaders);
		let headersToSend: Record<string, string> | undefined;
		if (headerKeys.length > 0 && !row.headersCleared) {
			if (originChanged && !row.confirmHeadersForNewOrigin) {
				return {
					ok: false,
					error: `${row.name || id}: MCP URL origin changed — clear custom headers (${headerKeys.join(", ")}) or confirm keeping them for the new origin.`,
				};
			}
			headersToSend = { ...row.originalHeaders };
		}

		let allowedToolsToSend: string[] | undefined;
		if (!row.allowedToolsTouched) {
			allowedToolsToSend = row.originalAllowedTools !== undefined ? [...row.originalAllowedTools] : undefined;
		} else if (row.allowedToolsMode === "allowlist") {
			const pendingTool = row.newAllowedTool.trim();
			allowedToolsToSend =
				pendingTool && !row.allowedTools.includes(pendingTool) ? [...row.allowedTools, pendingTool] : [...row.allowedTools];
		} else {
			allowedToolsToSend = undefined;
		}

		payload.push({
			id,
			name: row.name.trim() || id,
			url: validated.normalized,
			...(row.clearAuthToken ? { clearAuthToken: true } : trimmedToken ? { authToken: trimmedToken } : {}),
			enabled: row.enabled,
			...(headersToSend ? { headers: headersToSend } : {}),
			...(allowedToolsToSend !== undefined ? { allowedTools: allowedToolsToSend } : {}),
		});
	}
	return { ok: true, payload };
}

export function CloudMcpSettingsSection({ onFeedback }: { onFeedback?: (message: string) => void }) {
	const cloudApi = useCloudApiClient();
	const queryClient = useQueryClient();
	const footerSlot = useSettingsFooterSlot();
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState<EditableCloudMcpServer[]>([]);
	const [dirty, setDirty] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const query = useQuery({
		queryKey: CLOUD_MCP_SETTINGS_KEY,
		queryFn: () => cloudApi.getCloudMcpSettings(),
		retry: false,
	});

	const data = query.data;

	useEffect(() => {
		if (!data || dirty) return;
		const mapped: EditableCloudMcpServer[] = (data.servers ?? []).map(mapCloudMcpServerToEditable);
		setRows(mapped);
		if (mapped.length > 0) setOpen(true);
	}, [data, dirty]);

	const saveMutation = useMutation({
		mutationFn: (servers: CloudMcpServerInput[]) => cloudApi.saveCloudMcpSettings({ servers }),
		onSuccess: (updated: CloudMcpSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MCP_SETTINGS_KEY, updated);
			setDirty(false);
			setFormError(null);
			const msg = `Saved ${updated.servers.length} remote Cloud MCP ${updated.servers.length === 1 ? "server" : "servers"}.`;
			if (onFeedback) {
				setNotice(null);
				onFeedback(msg);
			} else {
				setNotice(msg);
			}
			void invalidateHealthCache(queryClient);
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const clearMutation = useMutation({
		mutationFn: () => cloudApi.deleteCloudMcpSettings(),
		onSuccess: (updated: CloudMcpSettingsResponse) => {
			queryClient.setQueryData(CLOUD_MCP_SETTINGS_KEY, updated);
			setRows([]);
			setDirty(false);
			setFormError(null);
			onFeedback?.("Cleared remote Cloud MCP servers.");
			void invalidateHealthCache(queryClient);
		},
		onError: (cause: unknown) => setFormError(errorMessage(cause)),
	});

	const busy = saveMutation.isPending || clearMutation.isPending;

	const addServer = () => {
		if (rows.length >= CLOUD_MCP_MAX_SERVERS) {
			setFormError(`At most ${CLOUD_MCP_MAX_SERVERS} remote Cloud MCP servers are allowed.`);
			return;
		}
		setOpen(true);
		setDirty(true);
		setFormError(null);
		setRows((prev) => [
			...prev,
			{
				localKey: `new-mcp:${Date.now()}:${prev.length}`,
				id: "",
				name: "",
				url: "",
				authToken: "",
				clearAuthToken: false,
				enabled: true,
				allowedToolsMode: "all",
				allowedTools: [],
				newAllowedTool: "",
				originalAllowedTools: undefined,
				allowedToolsTouched: false,
				originalUrl: null,
				hasAuthToken: false,
				tokenHint: null,
				originalHeaders: {},
				headersCleared: false,
				confirmHeadersForNewOrigin: false,
			},
		]);
	};

	const addAllowedTool = (idx: number) => {
		setDirty(true);
		setFormError(null);
		setRows((prev) =>
			prev.map((r, i) => {
				if (i !== idx) return r;
				const trimmed = r.newAllowedTool.trim();
				if (!trimmed) return r;
				const nextTools = r.allowedTools.includes(trimmed) ? r.allowedTools : [...r.allowedTools, trimmed];
				return {
					...r,
					allowedToolsMode: "allowlist",
					allowedTools: nextTools,
					newAllowedTool: "",
					allowedToolsTouched: true,
				};
			}),
		);
	};

	const submitSaved = () => {
		if (busy) return;
		setNotice(null);
		const serialized = serializeCloudMcpServersForSave(rows);
		if (!serialized.ok) {
			setFormError(serialized.error);
			return;
		}
		setFormError(null);
		saveMutation.mutate(serialized.payload);
	};

	const handleSave = (event: React.FormEvent) => {
		event.preventDefault();
		submitSaved();
	};

	const handleDiscard = () => {
		if (!data) return;
		setRows((data.servers ?? []).map(mapCloudMcpServerToEditable));
		setDirty(false);
		setFormError(null);
	};

	if (query.isError) return null;

	const saveBar = (
		<SaveBar
			dirty={dirty}
			saving={saveMutation.isPending}
			disabled={busy || !data?.vaultConfigured}
			onDiscard={handleDiscard}
			discardLabel="Discard"
			saveLabel="Save MCP servers"
			savingLabel="Saving…"
			onSave={submitSaved}
			className="px-5"
			data-cloud-mcp-save-bar=""
			saveButtonProps={{ "data-cloud-mcp-save": "" }}
		/>
	);

	return (
		<section className="border-t border-line pt-5" aria-labelledby="cloud-mcp-title" data-cloud-mcp-settings="">
			<Disclosure
				variant="row"
				open={open}
				onOpenChange={setOpen}
				iconSize={14}
				title={
					<h2 id="cloud-mcp-title" className="flex items-center gap-2 text-ui font-semibold text-ink">
						<Plug size={14} {...LUCIDE} className="text-muted" />
						<span>Remote Cloud MCP Servers</span>
					</h2>
				}
				titleClassName=""
				subtitle={`Owner-allowlisted remote HTTPS Streamable HTTP MCP servers (up to ${CLOUD_MCP_MAX_SERVERS}, stored in vault:cloud_mcp).`}
				badge={<Badge variant="neutral">{rows.length}</Badge>}
				triggerClassName="gap-3"
				triggerAttrs={{ "data-cloud-mcp-toggle": "" }}
				panelClassName="mt-3 pl-5"
			>
				{query.isPending ? (
					<SkeletonLines lines={2} />
				) : (
					<>
						<form id="cloud-mcp-form" onSubmit={handleSave} noValidate className="space-y-3" data-cloud-mcp-form="">
							<p className="flex items-center gap-1.5 text-meta text-muted">
								<ShieldAlert size={14} {...LUCIDE} className="shrink-0 text-subtle" />
								<span>
									Enabling Cloud MCP on a conversation immediately and irreversibly locks that conversation to{" "}
									<strong className="font-medium text-ink">external_tools</strong> (disabling Private Memory).
								</span>
							</p>

							{notice && (
								<div role="status">
									<Callout title={notice} />
								</div>
							)}
							{formError && (
								<div role="alert" data-cloud-mcp-error="">
									<Callout tone="red">{formError}</Callout>
								</div>
							)}

							{rows.length === 0 ? (
								<p className="text-meta text-muted">No remote Cloud MCP servers allowlisted yet.</p>
							) : (
								<div className="space-y-3">
									{rows.map((row, idx) => {
										const headerKeys = Object.keys(row.originalHeaders);
										const prevNorm = row.originalUrl
											? validateCloudHttpsOrigin(row.originalUrl, { allowPath: true, allowQuery: true })
											: null;
										const nextNorm = validateCloudHttpsOrigin(row.url, { allowPath: true, allowQuery: true });
										const rowOriginChanged = Boolean(prevNorm?.ok && nextNorm.ok && prevNorm.origin !== nextNorm.origin);
										return (
											<div
												key={row.localKey}
												data-cloud-mcp-row={row.id || idx}
												className="space-y-2 rounded-sm border border-line bg-soft/40 p-3"
											>
												<div className="flex flex-wrap items-center justify-between gap-2">
													<div className="flex items-center gap-2">
														<Switch
															checked={row.enabled}
															aria-label={`Enable MCP server ${row.name || row.id || idx + 1}`}
															onCheckedChange={(checked) => {
																setDirty(true);
																setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, enabled: checked } : r)));
															}}
														/>
														<span className="text-meta font-medium text-ink">{row.name || row.id || "New MCP server"}</span>
													</div>
													<IconButton
														type="button"
														size="icon-xs"
														onClick={() => {
															setDirty(true);
															setRows((prev) => prev.filter((_, i) => i !== idx));
														}}
														label={`Remove MCP server ${row.name || row.id || idx}`}
														className="text-subtle hover:bg-red-soft hover:text-red"
													>
														<Trash2 size={14} {...LUCIDE} />
													</IconButton>
												</div>

												<div className="grid gap-2 sm:grid-cols-2">
													<Input
														mono
														value={row.id}
														disabled={busy}
														onChange={(e) => {
															setDirty(true);
															setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, id: e.target.value } : r)));
														}}
														placeholder="Server ID (e.g. linear)"
														aria-label={`MCP Server ID ${idx + 1}`}
														spellCheck={false}
														data-cloud-mcp-id={idx}
													/>
													<Input
														value={row.name}
														disabled={busy}
														onChange={(e) => {
															setDirty(true);
															setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r)));
														}}
														placeholder="Display name (e.g. Linear MCP)"
														aria-label={`MCP Server name ${idx + 1}`}
													/>
													<Input
														mono
														type="url"
														value={row.url}
														disabled={busy}
														onChange={(e) => {
															setDirty(true);
															setFormError(null);
															setRows((prev) =>
																prev.map((r, i) => (i === idx ? { ...r, url: e.target.value, confirmHeadersForNewOrigin: false } : r)),
															);
														}}
														placeholder="https://mcp.example.com/v1"
														aria-label={`MCP Server URL ${idx + 1}`}
														spellCheck={false}
														data-cloud-mcp-url={idx}
													/>
													<Input
														mono
														type="password"
														value={row.authToken}
														disabled={busy || row.clearAuthToken}
														onChange={(e) => {
															setDirty(true);
															setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, authToken: e.target.value } : r)));
														}}
														placeholder={
															row.clearAuthToken
																? "Saved token will be removed"
																: row.hasAuthToken
																	? `Saved (${row.tokenHint ?? "••••"}) — leave blank to keep`
																	: "Optional Bearer token"
														}
														aria-label={`MCP Server Auth Token ${idx + 1}`}
														autoComplete="new-password"
														data-cloud-mcp-token={idx}
													/>
												</div>

												<div className="space-y-2 rounded-xs border border-line bg-page/50 p-2">
													<div className="flex flex-wrap items-center justify-between gap-2">
														<SegmentedControl
															label={`Tool access policy for MCP server ${idx + 1}`}
															value={row.allowedToolsMode}
															size="xs"
															onChange={(allowedToolsMode) => {
																setDirty(true);
																setRows((prev) =>
																	prev.map((r, i) => (i === idx ? { ...r, allowedToolsMode, allowedToolsTouched: true } : r)),
																);
															}}
															data-cloud-mcp-tools-mode={idx}
														>
															<SegmentedControlItem value="all" disabled={busy} data-cloud-mcp-tools-mode-all={idx}>
																All server tools
															</SegmentedControlItem>
															<SegmentedControlItem value="allowlist" disabled={busy} data-cloud-mcp-tools-mode-allowlist={idx}>
																Allowlist only
															</SegmentedControlItem>
														</SegmentedControl>
														{row.hasAuthToken && (
															<Button
																type="button"
																size="sm"
																variant="ghost"
																onClick={() => {
																	setDirty(true);
																	setRows((prev) =>
																		prev.map((r, i) => (i === idx ? { ...r, clearAuthToken: !r.clearAuthToken, authToken: "" } : r)),
																	);
																}}
															>
																{row.clearAuthToken ? "Keep token" : "Clear token"}
															</Button>
														)}
													</div>

													{row.allowedToolsMode === "allowlist" && (
														<div className="space-y-1.5" data-cloud-mcp-allowlist={idx}>
															{row.allowedTools.length === 0 ? (
																<p className="text-meta text-yellow" data-cloud-mcp-tools-deny-all={idx}>
																	Empty allowlist — denies all tools on this server.
																</p>
															) : (
																<div className="flex flex-wrap gap-1.5">
																	{row.allowedTools.map((tool, toolIdx) => (
																		<span
																			key={`${tool}-${toolIdx}`}
																			data-cloud-mcp-tool-chip={tool}
																			className="inline-flex items-center gap-1 rounded-xs border border-line bg-soft px-1.5 py-0.5 font-mono text-meta text-ink"
																		>
																			<span>{tool}</span>
																			<Pressable
																				type="button"
																				variant="unstyled"
																				disabled={busy}
																				aria-label={`Remove allowed tool ${tool}`}
																				data-cloud-mcp-tool-remove={tool}
																				onClick={() => {
																					setDirty(true);
																					setRows((prev) =>
																						prev.map((r, i) =>
																							i === idx
																								? {
																										...r,
																										allowedTools: r.allowedTools.filter((_, ti) => ti !== toolIdx),
																										allowedToolsTouched: true,
																									}
																								: r,
																						),
																					);
																				}}
																				className="size-4 justify-center rounded-xs text-subtle hover:text-ink"
																			>
																				<X size={14} {...LUCIDE} />
																			</Pressable>
																		</span>
																	))}
																</div>
															)}
															<div className="flex items-center gap-1.5">
																<Input
																	mono
																	value={row.newAllowedTool}
																	disabled={busy}
																	onChange={(e) => {
																		setDirty(true);
																		setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, newAllowedTool: e.target.value } : r)));
																	}}
																	onKeyDown={(e) => {
																		if (e.key === "Enter") {
																			e.preventDefault();
																			addAllowedTool(idx);
																		}
																	}}
																	placeholder="Exact tool name (commas preserved literally)"
																	aria-label={`Add allowed tool for MCP server ${idx + 1}`}
																	className="h-7 flex-1 text-meta"
																	data-cloud-mcp-tool-input={idx}
																/>
																<Button
																	type="button"
																	size="sm"
																	variant="outline"
																	disabled={busy || !row.newAllowedTool.trim()}
																	onClick={() => addAllowedTool(idx)}
																	data-cloud-mcp-tool-add={idx}
																>
																	Add
																</Button>
															</div>
														</div>
													)}
												</div>

												{headerKeys.length > 0 && (
													<div
														data-cloud-mcp-headers-bar={idx}
														className={cn(
															"flex flex-wrap items-center justify-between gap-2 rounded-xs border px-2.5 py-1.5 text-meta",
															rowOriginChanged && !row.headersCleared
																? "border-yellow/35 bg-yellow-soft/60 text-ink"
																: "border-line bg-page/60 text-muted",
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
																	data-cloud-mcp-restore-headers={idx}
																	onClick={() => {
																		setDirty(true);
																		setFormError(null);
																		setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, headersCleared: false } : r)));
																	}}
																>
																	Restore headers
																</Button>
															</>
														) : rowOriginChanged ? (
															<>
																<span className="min-w-0 flex-1">
																	MCP URL origin changed — custom headers ({headerKeys.join(", ")}) require clearing or confirmation.
																</span>
																<div className="flex flex-wrap items-center gap-2">
																	<label className="inline-flex cursor-pointer items-center gap-1.5 text-meta font-medium text-ink">
																		<Checkbox
																			checked={row.confirmHeadersForNewOrigin}
																			disabled={busy}
																			data-cloud-mcp-confirm-headers={idx}
																			aria-label="Keep for new origin"
																			onCheckedChange={(checked) => {
																				setDirty(true);
																				setFormError(null);
																				setRows((prev) =>
																					prev.map((r, i) => (i === idx ? { ...r, confirmHeadersForNewOrigin: checked } : r)),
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
																		data-cloud-mcp-clear-headers={idx}
																		onClick={() => {
																			setDirty(true);
																			setFormError(null);
																			setRows((prev) =>
																				prev.map((r, i) =>
																					i === idx ? { ...r, headersCleared: true, confirmHeadersForNewOrigin: false } : r,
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
																<span data-cloud-mcp-headers-preserved={idx}>
																	Preserving {headerKeys.length} custom {headerKeys.length === 1 ? "header" : "headers"} (
																	{headerKeys.join(", ")}) on same origin.
																</span>
																<Button
																	type="button"
																	size="sm"
																	variant="ghost"
																	disabled={busy}
																	data-cloud-mcp-clear-headers={idx}
																	onClick={() => {
																		setDirty(true);
																		setFormError(null);
																		setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, headersCleared: true } : r)));
																	}}
																>
																	Clear headers
																</Button>
															</>
														)}
													</div>
												)}
											</div>
										);
									})}
								</div>
							)}

							<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={busy || rows.length >= CLOUD_MCP_MAX_SERVERS}
									onClick={addServer}
									data-cloud-mcp-add=""
								>
									<Plus size={14} {...LUCIDE} />
									<span>Add MCP server</span>
								</Button>
								<div className="flex items-center gap-2">
									{(data?.servers.length ?? 0) > 0 && (
										<Button
											type="button"
											variant="ghost"
											size="sm"
											disabled={busy}
											onClick={() => clearMutation.mutate()}
											className="text-red hover:bg-red-soft hover:text-red"
										>
											Clear all
										</Button>
									)}
								</div>
							</div>
						</form>
						{!footerSlot && (
							<div className="mt-3">
								<SaveBar
									dirty={dirty}
									alwaysVisible
									saving={saveMutation.isPending}
									disabled={busy || !data?.vaultConfigured}
									saveLabel="Save MCP servers"
									savingLabel="Saving…"
									form="cloud-mcp-form"
									saveButtonProps={{ "data-cloud-mcp-save": "" }}
								/>
							</div>
						)}
					</>
				)}
			</Disclosure>
			{footerSlot ? createPortal(saveBar, footerSlot) : null}
		</section>
	);
}
