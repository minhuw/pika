/**
 * Zero-Monaco facade for the lazily loaded `LspBridge` singleton (`RFC-011` §4.3).
 * Imported by Workspace chrome (`WorkspaceTopBar`, `WorkspaceView`, `LspStatusPill`, `LspReferenceDrawer`)
 * without pulling `monaco-editor` into the main bundle.
 */
import type { NodeLspClient } from "./client/lsp";
import type { LspCatalogEntry, LspLocation } from "./contract";
import type { EditorStore } from "./editor";
import type { NodeFiles } from "./files";
import type { SurfaceContextChip } from "./workspace/surfaceContext";

export type LspDrawerKind = "references" | "definition" | "typeDefinition";

export interface LspDrawerState {
	open: boolean;
	nodeId: string;
	kind: LspDrawerKind;
	sourcePath: string;
	symbolName: string;
	loading: boolean;
	locations: readonly LspLocation[];
	truncated?: boolean;
	error?: string;
}

export interface LspTabStatusSummary {
	nodeId: string;
	path: string;
	serverId: string | null;
	projectRoot?: string;
	state: string;
	source?: string;
	version?: string;
	inSync: boolean;
	isOwner: boolean;
	diagnosticsStale: boolean;
	tooLarge: boolean;
	errorCount: number;
	warningCount: number;
	retryAfterMs?: number;
	installAvailable?: boolean;
	provisioningSupported?: boolean;
	catalogEntry?: LspCatalogEntry;
	error?: string;
	progressPhase?: string;
	progressPercent?: number;
}

export interface LspBridgeHostHooks {
	openFileTab(
		nodeId: string,
		filePath: string,
		options?: { line?: number; column?: number; focus?: boolean; sourceGroupId?: string },
	): void;
	openReadOnlyTargetTab(
		nodeId: string,
		filePath: string,
		options: { targetLine: number; column?: number; startLine?: number; generationId?: string; focus?: boolean },
	): void;
	onFixWithAgent?(chip: SurfaceContextChip): void;
}

export interface LspBridgeController {
	setHost(host: LspBridgeHostHooks): void;
	registerNode(nodeId: string, lsp: NodeLspClient, options?: { files?: NodeFiles; editorStore?: EditorStore }): () => void;
	updateNodeServices(nodeId: string, options: { files?: NodeFiles; editorStore?: EditorStore }): void;
	unregisterNode(nodeId: string): void;
	subscribeStatus(listener: () => void): () => void;
	getStatusRevision(): number;
	subscribeDrawer(listener: () => void): () => void;
	getDrawerSnapshot(): LspDrawerState;
	closeDrawer(): void;
	getTabStatus(nodeId: string, rawPath: string): LspTabStatusSummary | undefined;
	getNodeMarkerCounts(nodeId: string): { errors: number; warnings: number };
	navigateNodeMarkers(nodeId: string, direction: 1 | -1, sourceGroupId?: string): boolean;
	getNodeClient(nodeId: string): NodeLspClient | undefined;
	claimOwnership(nodeId: string, rawPath: string): Promise<void>;
	recheckDiagnostics(nodeId: string, rawPath: string): Promise<void>;
	installServer(nodeId: string, serverId: string): Promise<void>;
	trustWorkspace(nodeId: string, projectRoot: string, serverId: string): Promise<void>;
	restartServer(nodeId: string, serverId: string, projectRoot: string): Promise<void>;
	reopenFileBinding(nodeId: string, rawPath: string): Promise<void>;
	openLocation(nodeId: string, loc: LspLocation, sourceGroupId?: string): void;
	triggerFixWithAgent(nodeId: string, rawPath: string): void;
	closeFileBinding(nodeId: string, rawPath: string): void;
	dispose(): void;
}

export const EMPTY_LSP_DRAWER: LspDrawerState = {
	open: false,
	nodeId: "",
	kind: "references",
	sourcePath: "",
	symbolName: "",
	loading: false,
	locations: [],
};

let currentBridge: LspBridgeController | null = null;
const bridgeListeners = new Set<() => void>();

export function getLspBridge(): LspBridgeController | null {
	return currentBridge;
}

export function setLspBridge(bridge: LspBridgeController | null): void {
	if (currentBridge === bridge) return;
	currentBridge = bridge;
	for (const listener of [...bridgeListeners]) listener();
}

export function subscribeLspBridge(listener: () => void): () => void {
	bridgeListeners.add(listener);
	return () => bridgeListeners.delete(listener);
}
