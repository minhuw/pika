/**
 * Settings → Appearance → Agent avatars: built-in pack switcher + custom Magpie pack generator.
 *
 * Uses only the canonical `components/ui/` primitives (no raw buttons/inputs/selects, no ad-hoc
 * dialogs) and keeps every generation job released on success, failure, cancellation, and unmount.
 */
import { MoreHorizontal } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
	Badge,
	Button,
	Callout,
	cn,
	ConfirmDialog,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuIcon,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Field,
	IconButton,
	Input,
	Row,
	RowList,
	Section,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "../../components/ui";
import { Icon, uiIcon } from "../../components/icons";
import type { NodesClient, NodesSnapshot, NodeView } from "../client";
import type { MagpieImageModel } from "../contract";
import {
	BUILT_IN_AVATAR_PACKS,
	type CustomAvatarPack,
	customPackId,
	deleteCustomPack,
	listCustomPacks,
	readActiveAvatarPackId,
	saveCustomPack,
	setActiveAvatarPackId,
	subscribeAvatarPackChange,
} from "../avatar-packs/customPackStore";
import {
	type AvatarTileState,
	bytesToDataUrl,
	buildTilePrompt,
	chooseDefaultImageModel,
	compositeAvatarSheet,
	createTileJobId,
	findImageGenNode,
	generateAvatarTile,
	generateAvatarTiles,
	imageGenTransportForNode,
	listImageModels,
	MAX_TILE_CONCURRENCY,
	redrawAvatarTile,
	resolveTileSubjects,
	SHEET_GRID,
	TILE_COUNT,
	type ImageGenTransport,
} from "../avatar-packs/magpiePackGenerator";

const DEFAULT_MODEL_VALUE = "__magpie_default__";
const SHEET_GRID_DENOMINATOR = Math.max(1, SHEET_GRID - 1);
const EMPTY_NODES: readonly NodeView[] = [];
const EMPTY_SNAPSHOT: NodesSnapshot = { status: "loading", nodes: [] };
const noopSubscribe = () => () => {};
const getEmptySnapshot = () => EMPTY_SNAPSHOT;

function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	return typeof error === "string" && error.length > 0 ? error : "Something went wrong.";
}

function readClientNodes(client: NodesClient | null | undefined): readonly NodeView[] {
	if (!client || typeof client.getSnapshot !== "function") return EMPTY_NODES;
	try {
		return client.getSnapshot().nodes ?? EMPTY_NODES;
	} catch {
		return EMPTY_NODES;
	}
}

function sheetCellStyle(sheetUrl: string, tileIndex: number, size?: number): CSSProperties {
	const col = tileIndex % SHEET_GRID;
	const row = Math.floor(tileIndex / SHEET_GRID);
	return {
		...(size !== undefined ? { width: size, height: size } : {}),
		backgroundImage: `url(${sheetUrl})`,
		backgroundSize: `${SHEET_GRID * 100}% ${SHEET_GRID * 100}%`,
		backgroundPosition: `${(col / SHEET_GRID_DENOMINATOR) * 100}% ${(row / SHEET_GRID_DENOMINATOR) * 100}%`,
		backgroundRepeat: "no-repeat",
	};
}

function SheetDisc({
	sheetUrl,
	tileIndex,
	diameter,
	dimmed = false,
}: {
	sheetUrl: string;
	tileIndex: number;
	diameter: number;
	dimmed?: boolean;
}) {
	return (
		<span
			aria-hidden="true"
			className={cn("block shrink-0 rounded-full bg-soft", dimmed && "opacity-50")}
			style={sheetCellStyle(sheetUrl, tileIndex, diameter)}
		/>
	);
}

function ImageDisc({ src, diameter, dimmed = false }: { src: string; diameter: number; dimmed?: boolean }) {
	return (
		<span
			aria-hidden="true"
			className={cn("block shrink-0 overflow-hidden rounded-full bg-soft", dimmed && "opacity-50")}
			style={{ width: diameter, height: diameter }}
		>
			<img src={src} alt="" className="size-full object-cover" draggable={false} />
		</span>
	);
}

function PackPreviewStrip({ id, spriteUrl, sheetDataUrl }: { id: string; spriteUrl?: string | null; sheetDataUrl?: string }) {
	if (spriteUrl) {
		return (
			<span className="flex items-center gap-0.5" aria-hidden="true" data-avatar-pack-preview-strip={id}>
				{[0, 1, 2, 3, 4].map((col) => (
					<span key={col} className="block shrink-0 rounded-full bg-soft" style={sheetCellStyle(spriteUrl, col, 24)} />
				))}
			</span>
		);
	}
	if (sheetDataUrl) {
		return (
			<span className="flex items-center gap-0.5" aria-hidden="true" data-avatar-pack-preview-strip={id}>
				{[0, 1, 2, 3, 4].map((index) => (
					<SheetDisc key={index} sheetUrl={sheetDataUrl} tileIndex={index} diameter={24} />
				))}
			</span>
		);
	}
	return (
		<span className="flex items-center gap-0.5" aria-hidden="true" data-avatar-pack-preview-strip={id}>
			{[0, 1, 2, 3, 4].map((index) => (
				<span
					key={index}
					className="flex shrink-0 items-center justify-center rounded-full bg-soft text-muted"
					style={{ width: 24, height: 24 }}
				>
					<Icon name="model" {...uiIcon(14)} />
				</span>
			))}
		</span>
	);
}

function tileStatusLabel(status: AvatarTileState["status"]): string {
	if (status === "generating") return "Drawing…";
	if (status === "queued") return "Queued";
	return "";
}

export interface AvatarPackSettingsSectionProps {
	workspace?: {
		client?: NodesClient | null;
		nodes?: readonly NodeView[];
	};
	client?: NodesClient | null;
	nodes?: readonly NodeView[];
	onFeedback?: (message: string) => void;
	className?: string;
}

export function AvatarPackSettingsSection({
	workspace,
	client: clientProp,
	nodes: nodesProp,
	onFeedback,
	className,
}: AvatarPackSettingsSectionProps = {}) {
	const client = clientProp ?? workspace?.client ?? null;
	const externalNodes = nodesProp ?? workspace?.nodes;
	const hasExternalNodes = externalNodes !== undefined;
	const canSubscribe = !hasExternalNodes && typeof client?.subscribe === "function" && typeof client?.getSnapshot === "function";
	const runtimeSnapshot = useSyncExternalStore(
		canSubscribe ? client!.subscribe : noopSubscribe,
		canSubscribe ? client!.getSnapshot : getEmptySnapshot,
	);
	const allNodes: readonly NodeView[] = hasExternalNodes
		? (externalNodes ?? EMPTY_NODES)
		: canSubscribe
			? runtimeSnapshot.nodes
			: readClientNodes(client);
	const imageNode = useMemo(() => findImageGenNode(allNodes, client), [allNodes, client]);
	const imageNodeId = imageNode?.info.id ?? null;
	const transport = useMemo<ImageGenTransport | null>(
		() => (client && imageNodeId ? imageGenTransportForNode(client, imageNodeId) : null),
		[client, imageNodeId],
	);

	const nameId = useId();
	const modelSelectId = useId();
	const promptId = useId();
	const subjectsId = useId();

	const [customPacks, setCustomPacks] = useState<CustomAvatarPack[]>([]);
	const [activePackId, setActivePackIdState] = useState<string>(() => readActiveAvatarPackId());
	const [deletingPack, setDeletingPack] = useState<CustomAvatarPack | null>(null);

	const refreshPacks = useCallback(async () => {
		try {
			setCustomPacks(await listCustomPacks());
		} catch (cause) {
			setPackError(errorMessage(cause));
		}
	}, []);

	useEffect(() => {
		void refreshPacks();
		return subscribeAvatarPackChange(() => {
			setActivePackIdState(readActiveAvatarPackId());
			void refreshPacks();
		});
	}, [refreshPacks]);

	const [models, setModels] = useState<MagpieImageModel[]>([]);
	const [modelsState, setModelsState] = useState<"idle" | "loading" | "ready" | "error">("idle");
	const [modelsError, setModelsError] = useState<string | null>(null);
	const [modelsReloadKey, setModelsReloadKey] = useState(0);
	const [modelValue, setModelValue] = useState<string>(DEFAULT_MODEL_VALUE);
	const userChoseModelRef = useRef(false);

	useEffect(() => {
		if (!transport || !imageNodeId) {
			setModels([]);
			setModelsState("idle");
			setModelsError(null);
			return;
		}
		let cancelled = false;
		setModelsState("loading");
		setModelsError(null);
		listImageModels(transport)
			.then((list) => {
				if (cancelled) return;
				setModels(list);
				setModelsState("ready");
				if (!userChoseModelRef.current) {
					const preferred = chooseDefaultImageModel(list);
					setModelValue(preferred || DEFAULT_MODEL_VALUE);
				}
			})
			.catch((cause: unknown) => {
				if (cancelled) return;
				setModels([]);
				setModelsState("error");
				setModelsError(errorMessage(cause));
			});
		return () => {
			cancelled = true;
		};
	}, [transport, imageNodeId, modelsReloadKey]);

	const modelItems = useMemo(
		() => [
			{ value: DEFAULT_MODEL_VALUE, label: "Magpie default" },
			...models.map((model) => ({ value: model.id, label: model.name || model.label || model.id })),
		],
		[models],
	);

	const [packName, setPackName] = useState("");
	const [stylePrompt, setStylePrompt] = useState("");
	const [subjectsInput, setSubjectsInput] = useState("");
	const [editingPackId, setEditingPackId] = useState<string | null>(null);
	const [tileSubjects, setTileSubjects] = useState<string[]>([]);
	const [tiles, setTilesState] = useState<AvatarTileState[]>([]);
	const tilesRef = useRef<AvatarTileState[]>([]);
	const setTiles = useCallback((next: readonly AvatarTileState[] | ((current: AvatarTileState[]) => readonly AvatarTileState[])) => {
		const current = tilesRef.current;
		const value = typeof next === "function" ? next(current) : next;
		if (value === current) return;
		const copy = [...value];
		tilesRef.current = copy;
		setTilesState(copy);
	}, []);
	const [sheetDataUrl, setSheetDataUrl] = useState<string | null>(null);
	const [previewSize, setPreviewSize] = useState<"24" | "42">("42");
	const [generationPhase, setGenerationPhase] = useState<"idle" | "generating" | "composing">("idle");
	const [generationError, setGenerationError] = useState<string | null>(null);
	const [packError, setPackError] = useState<string | null>(null);
	const [redrawingIndex, setRedrawingIndex] = useState<number | null>(null);
	const [saving, setSaving] = useState(false);
	const abortRef = useRef<AbortController | null>(null);
	const runIdRef = useRef(0);
	const redrawAttemptRef = useRef(1);

	const busy = generationPhase !== "idle" || redrawingIndex !== null || saving;
	const previewPx = previewSize === "42" ? 42 : 24;
	const completedCount = tiles.filter((tile) => tile.status === "done").length;
	const generatorVisible = Boolean(imageNode);
	const canRedraw = Boolean(imageNode && transport);

	const invalidateDraftWork = useCallback(
		(reason: string) => {
			runIdRef.current += 1;
			abortRef.current?.abort();
			abortRef.current = null;
			setGenerationPhase("idle");
			setRedrawingIndex(null);
			setTiles((current) => {
				let changed = false;
				const next = current.map((tile) => {
					if (tile.status !== "queued" && tile.status !== "generating") return tile;
					changed = true;
					return { ...tile, status: "error" as const, error: reason };
				});
				return changed ? next : current;
			});
			return runIdRef.current;
		},
		[setTiles],
	);

	useEffect(() => {
		return () => {
			invalidateDraftWork("Image node disconnected");
		};
	}, [imageNodeId, invalidateDraftWork]);

	const activatePack = (packId: string) => {
		setActivePackIdState(setActiveAvatarPackId(packId));
	};

	const startEdit = (pack: CustomAvatarPack) => {
		invalidateDraftWork("Draft changed");
		setGenerationError(null);
		setPackError(null);
		setEditingPackId(pack.id);
		setPackName(pack.name);
		setStylePrompt(pack.prompt);
		setSubjectsInput((pack.tileSubjects ?? []).join("\n"));
		setModelValue(pack.model || DEFAULT_MODEL_VALUE);
		userChoseModelRef.current = true;
		const subjects = resolveTileSubjects(pack.tileSubjects, pack.name);
		setTileSubjects(subjects);
		setTiles(
			subjects.map((subject, index) => ({
				index,
				subject,
				status: "done" as const,
			})),
		);
		setSheetDataUrl(pack.sheetDataUrl);
		setPreviewSize("42");
	};

	const resetDraft = () => {
		invalidateDraftWork("Draft cleared");
		setGenerationError(null);
		setPackError(null);
		setEditingPackId(null);
		setPackName("");
		setStylePrompt("");
		setSubjectsInput("");
		setTileSubjects([]);
		setTiles([]);
		setSheetDataUrl(null);
		userChoseModelRef.current = false;
		const preferred = chooseDefaultImageModel(models);
		setModelValue(preferred || DEFAULT_MODEL_VALUE);
	};

	const cancelGeneration = () => {
		abortRef.current?.abort();
	};

	const startGeneration = async () => {
		if (!transport) {
			setGenerationError("The node channel is not connected.");
			return;
		}
		const name = packName.trim();
		const prompt = stylePrompt.trim();
		if (!name || !prompt || generationPhase !== "idle" || redrawingIndex !== null) return;
		const subjects = resolveTileSubjects(subjectsInput, name);
		setTileSubjects(subjects);
		const runId = invalidateDraftWork("Generation restarted");
		const controller = new AbortController();
		abortRef.current = controller;
		setSheetDataUrl(null);
		setGenerationError(null);
		setPackError(null);
		setGenerationPhase("generating");
		setTiles(subjects.map((subject, index) => ({ index, subject, status: "queued" as const })));
		try {
			const result = await generateAvatarTiles({
				transport,
				name,
				prompt,
				...(modelValue !== DEFAULT_MODEL_VALUE ? { model: modelValue } : {}),
				subjects,
				concurrency: MAX_TILE_CONCURRENCY,
				signal: controller.signal,
				onProgress: (progress) => {
					if (runIdRef.current !== runId) return;
					setTiles(progress.tiles);
				},
			});
			if (runIdRef.current !== runId) return;
			setTiles(result.tiles);
			if (result.cancelled) {
				setGenerationPhase("idle");
				return;
			}
			const allDone = result.tiles.length === TILE_COUNT && result.tiles.every((tile) => tile.status === "done" && Boolean(tile.dataUrl));
			if (allDone) {
				setGenerationPhase("composing");
				try {
					const sheet = await compositeAvatarSheet(result.tiles.map((tile) => tile.dataUrl!));
					if (runIdRef.current !== runId || controller.signal.aborted) return;
					setSheetDataUrl(sheet);
				} catch (cause) {
					if (runIdRef.current !== runId || controller.signal.aborted) return;
					setGenerationError(errorMessage(cause));
				}
			}
			if (runIdRef.current === runId && !controller.signal.aborted) setGenerationPhase("idle");
		} catch (cause) {
			if (runIdRef.current !== runId) return;
			if (controller.signal.aborted) {
				setGenerationPhase("idle");
				return;
			}
			setGenerationError(errorMessage(cause));
			setGenerationPhase("idle");
		} finally {
			if (abortRef.current === controller) abortRef.current = null;
		}
	};

	const regenerateTile = async (index: number) => {
		if (!transport || generationPhase !== "idle" || redrawingIndex !== null) return;
		const existing = tilesRef.current[index];
		if (!existing) return;
		const runId = runIdRef.current;
		const controller = new AbortController();
		abortRef.current = controller;
		const subject = tileSubjects[index] ?? resolveTileSubjects(subjectsInput, packName)[index] ?? `Avatar ${index + 1}`;
		setRedrawingIndex(index);
		setGenerationError(null);
		setTiles((current) => current.map((tile, i) => (i === index ? { ...tile, status: "generating", error: undefined } : tile)));
		try {
			if (sheetDataUrl) {
				const result = await redrawAvatarTile({
					transport,
					prompt: stylePrompt,
					subject,
					...(modelValue !== DEFAULT_MODEL_VALUE ? { model: modelValue } : {}),
					sheetDataUrl,
					tileIndex: index,
					signal: controller.signal,
				});
				if (runIdRef.current !== runId || controller.signal.aborted || !tilesRef.current[index]) return;
				setTiles((current) =>
					current.map((tile, i) =>
						i === index
							? { index, subject, status: "done", dataUrl: result.dataUrl, mimeType: result.mimeType, jobId: result.jobId }
							: tile,
					),
				);
				if (result.sheetDataUrl) setSheetDataUrl(result.sheetDataUrl);
			} else {
				const generated = await generateAvatarTile(transport, {
					jobId: createTileJobId(index, redrawAttemptRef.current++),
					prompt: buildTilePrompt(stylePrompt, subject),
					...(modelValue !== DEFAULT_MODEL_VALUE ? { model: modelValue } : {}),
					signal: controller.signal,
				});
				if (runIdRef.current !== runId || controller.signal.aborted || !tilesRef.current[index]) return;
				const dataUrl = bytesToDataUrl(generated.bytes, generated.mimeType);
				const next = tilesRef.current.map((tile, i) =>
					i === index
						? {
								index,
								subject,
								status: "done" as const,
								dataUrl,
								mimeType: generated.mimeType,
								jobId: generated.jobId,
							}
						: tile,
				);
				setTiles(next);
				if (next.length === TILE_COUNT && next.every((tile) => tile.status === "done" && Boolean(tile.dataUrl))) {
					setGenerationPhase("composing");
					try {
						const sheet = await compositeAvatarSheet(next.map((tile) => tile.dataUrl!));
						if (runIdRef.current !== runId || controller.signal.aborted) return;
						setSheetDataUrl(sheet);
					} catch (cause) {
						if (runIdRef.current !== runId || controller.signal.aborted) return;
						setGenerationError(errorMessage(cause));
					} finally {
						if (runIdRef.current === runId) setGenerationPhase("idle");
					}
				}
			}
		} catch (cause) {
			if (runIdRef.current !== runId || controller.signal.aborted) return;
			setTiles((current) => current.map((tile, i) => (i === index ? { ...tile, status: "error", error: errorMessage(cause) } : tile)));
		} finally {
			if (abortRef.current === controller) abortRef.current = null;
			if (runIdRef.current === runId) setRedrawingIndex(null);
		}
	};

	const saveDraft = async () => {
		if (!sheetDataUrl || tiles.some((tile) => tile.status !== "done") || saving) return;
		const runId = runIdRef.current;
		setSaving(true);
		setGenerationError(null);
		setPackError(null);
		try {
			const saved = await saveCustomPack({
				...(editingPackId ? { id: editingPackId } : {}),
				name: packName.trim() || "Custom pack",
				prompt: stylePrompt.trim(),
				model: modelValue === DEFAULT_MODEL_VALUE ? "" : modelValue,
				sheetDataUrl,
				tileSubjects,
			});
			await refreshPacks();
			if (runIdRef.current !== runId) return;
			setEditingPackId(saved.id);
			setActivePackIdState(setActiveAvatarPackId(customPackId(saved.id)));
			onFeedback?.(`Saved ${saved.name}`);
		} catch (cause) {
			const message = errorMessage(cause);
			setGenerationError(message);
			if (!generatorVisible) setPackError(message);
		} finally {
			setSaving(false);
		}
	};

	const confirmDelete = async () => {
		const pack = deletingPack;
		if (!pack) return;
		setDeletingPack(null);
		setPackError(null);
		try {
			await deleteCustomPack(pack.id);
			if (editingPackId === pack.id) resetDraft();
			onFeedback?.(`Deleted ${pack.name}`);
			await refreshPacks();
		} catch (cause) {
			setPackError(errorMessage(cause));
			await refreshPacks();
		}
	};

	return (
		<Section
			title="Agent avatars"
			description="Choose the picture shown beside each agent, or create a custom pack with Magpie image generation."
			divider
			className={className}
			data-avatar-pack-settings=""
		>
			<div data-avatar-pack-list="">
				<RowList>
					{BUILT_IN_AVATAR_PACKS.map((pack) => {
						const active = activePackId === pack.id;
						return (
							<Row
								key={pack.id}
								data-avatar-pack-option={pack.id}
								data-avatar-pack-active={active ? "true" : "false"}
								leading={<PackPreviewStrip id={pack.id} spriteUrl={pack.spriteUrl} />}
								title={pack.label}
								description={pack.description}
								right={
									<span className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
										{active ? (
											<Badge variant="accent" data-avatar-pack-active-badge={pack.id}>
												Active
											</Badge>
										) : (
											<Button
												type="button"
												variant="secondary"
												size="xs"
												onClick={() => activatePack(pack.id)}
												data-avatar-pack-activate={pack.id}
											>
												Activate
											</Button>
										)}
									</span>
								}
								className="cursor-pointer"
								onClick={() => activatePack(pack.id)}
							/>
						);
					})}
					{customPacks.map((pack) => {
						const optionId = customPackId(pack.id);
						const active = activePackId === optionId;
						return (
							<Row
								key={optionId}
								data-avatar-pack-option={optionId}
								data-avatar-pack-custom="true"
								data-avatar-pack-custom-id={pack.id}
								data-avatar-pack-active={active ? "true" : "false"}
								leading={<PackPreviewStrip id={optionId} sheetDataUrl={pack.sheetDataUrl} />}
								title={pack.name}
								description={`Custom pack · ${pack.tileSubjects?.length ?? TILE_COUNT} tiles`}
								right={
									<span className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
										{active ? (
											<Badge variant="accent" data-avatar-pack-active-badge={optionId}>
												Active
											</Badge>
										) : (
											<Button
												type="button"
												variant="secondary"
												size="xs"
												onClick={() => activatePack(optionId)}
												data-avatar-pack-activate={optionId}
											>
												Activate
											</Button>
										)}
										<DropdownMenu>
											<DropdownMenuTrigger
												render={
													<IconButton
														type="button"
														size="icon-xs"
														variant="ghost"
														label={`Actions for ${pack.name}`}
														data-avatar-pack-menu={pack.id}
													>
														<MoreHorizontal {...uiIcon(14)} />
													</IconButton>
												}
											/>
											<DropdownMenuContent align="end">
												<DropdownMenuItem onClick={() => startEdit(pack)} data-avatar-pack-edit={pack.id}>
													<DropdownMenuIcon>
														<Icon name="edit" {...uiIcon(14)} />
													</DropdownMenuIcon>
													<span>Edit / Redraw</span>
												</DropdownMenuItem>
												<DropdownMenuSeparator />
												<DropdownMenuItem variant="destructive" onClick={() => setDeletingPack(pack)} data-avatar-pack-delete={pack.id}>
													<DropdownMenuIcon>
														<Icon name="trash" {...uiIcon(14)} />
													</DropdownMenuIcon>
													<span>Delete</span>
												</DropdownMenuItem>
											</DropdownMenuContent>
										</DropdownMenu>
									</span>
								}
								className="cursor-pointer"
								onClick={() => activatePack(optionId)}
							/>
						);
					})}
				</RowList>
				{packError && (
					<p role="alert" className="mt-2 text-meta text-red" data-avatar-pack-list-error="">
						{packError}
					</p>
				)}
			</div>

			<div className="mt-6 border-t border-line pt-5" data-avatar-pack-generator="">
				<div className="flex flex-wrap items-start justify-between gap-2">
					<div className="min-w-0">
						<h3 className="text-ui font-semibold text-ink">Custom pack generator</h3>
						<p className="mt-0.5 text-meta text-muted">
							Generates 25 tiles into one sheet stored in this browser. The active pack stays untouched until Save.
						</p>
					</div>
					{generatorVisible && imageNode && <Badge variant="neutral">{imageNode.info.name}</Badge>}
				</div>

				{!generatorVisible ? (
					<p className="mt-2 text-meta text-muted" data-avatar-pack-no-imagegen="">
						Connect a node with Magpie image generation enabled to create custom avatar packs
					</p>
				) : (
					<form
						className="mt-3 space-y-3"
						onSubmit={(event) => {
							event.preventDefault();
							void startGeneration();
						}}
						data-avatar-pack-form=""
					>
						<div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
							<Field label="Pack name" htmlFor={nameId}>
								<Input
									id={nameId}
									value={packName}
									onChange={(event) => setPackName(event.target.value)}
									placeholder="Warm-Paper Animals"
									disabled={busy}
									data-avatar-pack-name=""
								/>
							</Field>
							<Field label="Image model" htmlFor={modelSelectId} hint={modelsState === "loading" ? "Loading image models…" : undefined}>
								<Select
									items={modelItems}
									value={modelValue}
									onValueChange={(next) => {
										userChoseModelRef.current = true;
										setModelValue(typeof next === "string" ? next : DEFAULT_MODEL_VALUE);
									}}
									disabled={busy || modelsState === "loading"}
								>
									<SelectTrigger
										id={modelSelectId}
										aria-label="Image model"
										data-avatar-pack-model-select=""
										data-selected-model={modelValue}
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{modelItems.map((item) => (
											<SelectItem key={item.value} value={item.value}>
												{item.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</Field>
						</div>

						{modelsState === "error" && (
							<Callout tone="red" title="Could not load image models">
								<div className="flex flex-wrap items-center justify-between gap-2 text-meta">
									<span>{modelsError}</span>
									<Button
										type="button"
										variant="outline"
										size="xs"
										onClick={() => setModelsReloadKey((value) => value + 1)}
										data-avatar-pack-models-retry=""
									>
										Retry
									</Button>
								</div>
							</Callout>
						)}

						<Field label="Style prompt" htmlFor={promptId}>
							<Textarea
								id={promptId}
								value={stylePrompt}
								onChange={(event) => setStylePrompt(event.target.value)}
								rows={3}
								placeholder="Soft warm-paper portrait illustration, muted palette, simple circular composition"
								disabled={busy}
								data-avatar-pack-prompt=""
							/>
						</Field>

						<Field
							label="Subject labels (optional)"
							htmlFor={subjectsId}
							hint="One per line. Leave blank to auto-fill 25 clean variations."
						>
							<Textarea
								id={subjectsId}
								value={subjectsInput}
								onChange={(event) => setSubjectsInput(event.target.value)}
								rows={2}
								placeholder="One label per line"
								disabled={busy}
								data-avatar-pack-subjects=""
							/>
						</Field>

						{generationError && (
							<p role="alert" className="text-meta text-red" data-avatar-pack-error="">
								{generationError}
							</p>
						)}

						<div className="flex flex-wrap items-center gap-2">
							{generationPhase === "generating" ? (
								<Button type="button" variant="secondary" size="sm" onClick={cancelGeneration} data-avatar-pack-stop="">
									Stop generating
								</Button>
							) : (
								<Button
									type="submit"
									variant={sheetDataUrl ? "secondary" : "primary"}
									size="sm"
									disabled={busy || !packName.trim() || !stylePrompt.trim()}
									data-avatar-pack-generate=""
								>
									{editingPackId ? "Regenerate 25 tiles" : "Generate 25 tiles"}
								</Button>
							)}
							{editingPackId && !busy && (
								<Button type="button" variant="ghost" size="sm" onClick={resetDraft} data-avatar-pack-cancel-edit="">
									Cancel edit
								</Button>
							)}
							{generationPhase === "generating" && (
								<span className="text-meta text-muted" data-avatar-pack-progress="">
									{completedCount} of {TILE_COUNT} tiles
								</span>
							)}
							{generationPhase === "composing" && (
								<span className="text-meta text-muted" data-avatar-pack-composing="">
									Composing sheet…
								</span>
							)}
						</div>
					</form>
				)}

				{tiles.length > 0 && (
					<div className="mt-4" data-avatar-pack-preview="">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<h4 className="text-ui font-medium text-ink">Approval preview</h4>
							<SegmentedControl<"24" | "42">
								label="Tile preview size"
								size="xs"
								value={previewSize}
								onChange={setPreviewSize}
								options={[
									["24", "24 px"],
									["42", "42 px"],
								]}
							/>
						</div>
						{!canRedraw && (
							<p className="mt-2 text-meta text-muted" data-avatar-pack-redraw-hint="">
								Connect a node with Magpie image generation enabled to redraw tiles.
							</p>
						)}
						<div className="mt-3 grid grid-cols-5 gap-2 max-sm:grid-cols-3" data-avatar-pack-tile-grid="">
							{tiles.map((tile) => {
								const failed = tile.status === "error" || tile.status === "cancelled";
								return (
									<div
										key={tile.index}
										className="flex min-w-0 flex-col items-center gap-1 rounded-sm bg-soft p-1.5"
										data-avatar-pack-tile={tile.index}
										data-tile-status={tile.status}
									>
										{tile.dataUrl ? (
											<ImageDisc src={tile.dataUrl} diameter={previewPx} dimmed={failed} />
										) : sheetDataUrl ? (
											<SheetDisc sheetUrl={sheetDataUrl} tileIndex={tile.index} diameter={previewPx} dimmed={failed} />
										) : (
											<span
												aria-hidden="true"
												className="flex shrink-0 items-center justify-center rounded-full bg-soft-hover text-muted"
												style={{ width: previewPx, height: previewPx }}
											>
												<Icon name="sparkle" {...uiIcon(14)} />
											</span>
										)}
										<div className="w-full truncate text-center text-meta text-muted" title={tile.subject}>
											{tile.subject}
										</div>
										{tile.status === "done" ? (
											<Button
												type="button"
												variant="ghost"
												size="xs"
												disabled={busy || !canRedraw}
												onClick={() => void regenerateTile(tile.index)}
												data-avatar-pack-redraw={tile.index}
											>
												Redraw
											</Button>
										) : failed ? (
											<>
												<span
													role="alert"
													className="line-clamp-2 text-center text-meta text-red"
													title={tile.error ?? undefined}
													data-avatar-pack-tile-error={tile.index}
												>
													{tile.error || (tile.status === "cancelled" ? "Cancelled" : "Failed")}
												</span>
												<Button
													type="button"
													variant="secondary"
													size="xs"
													disabled={busy || !canRedraw}
													onClick={() => void regenerateTile(tile.index)}
													data-avatar-pack-retry={tile.index}
												>
													Retry
												</Button>
											</>
										) : (
											<span className="text-meta text-muted">{tileStatusLabel(tile.status)}</span>
										)}
									</div>
								);
							})}
						</div>
						<div className="mt-3 flex flex-wrap items-center gap-2">
							<Button
								type="button"
								variant="primary"
								size="sm"
								disabled={saving || busy || !sheetDataUrl || tiles.some((tile) => tile.status !== "done")}
								onClick={() => void saveDraft()}
								data-avatar-pack-save=""
							>
								Save pack
							</Button>
							{editingPackId && !busy && <span className="text-meta text-muted">Editing {packName.trim() || "custom pack"}</span>}
						</div>
					</div>
				)}
			</div>

			{deletingPack && (
				<ConfirmDialog
					title={`Delete ${deletingPackName(deletingPack)}?`}
					confirmLabel="Delete pack"
					onCancel={() => setDeletingPack(null)}
					onConfirm={() => void confirmDelete()}
				>
					This removes the custom pack from this browser. Built-in packs stay.
				</ConfirmDialog>
			)}
		</Section>
	);
}

function deletingPackName(pack: CustomAvatarPack): string {
	return pack.name.trim() || "custom pack";
}

export default AvatarPackSettingsSection;
