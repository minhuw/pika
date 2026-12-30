import type { NodesClient } from "./client";

export interface ModelsPanelProps {
	nodeId: string;
	nodeName: string;
	client?: NodesClient;
	/** Invoked whenever provider credentials change (retained for prop compatibility). */
	onChanged?: () => void;
	/** When true, omits the outer section title. */
	embedded?: boolean;
	/** Optional toast feedback callback. */
	onFeedback?: (message: string) => void;
}

/**
 * Per-node model provider overrides were retired in `0.11.0` (`RFC-016` §6.1).
 * Tenant model providers are configured once in Settings › Models & Providers and synced automatically.
 */
export function ModelsPanel({ nodeId, nodeName, embedded = false }: ModelsPanelProps) {
	return (
		<section className={embedded ? "py-1" : "border-t border-line pt-4"} data-models-panel-retired={nodeId}>
			{!embedded && <h3 className="text-ui font-semibold text-ink">Model providers · {nodeName}</h3>}
			<p className="text-meta text-muted">
				Model providers are configured once at the tenant level in Settings › Models &amp; Providers and synced automatically to {nodeName}.
			</p>
		</section>
	);
}
