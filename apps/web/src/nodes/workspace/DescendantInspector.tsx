import type { AgentOrchestrationCommand, AgentStopTaskResult, StopTaskTarget } from "../contract";
import type { AgentMutationMeta } from "../optimistic-ledger";
import type { DescendantSelection } from "./descendants";
import { OrchestrationInspector } from "./OrchestrationInspector";
import type { OrchestrationSelection } from "./orchestration";

export interface DescendantInspectorProps {
	selection: DescendantSelection | OrchestrationSelection;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onSteerWorker?: (workerId: string, message: string) => Promise<void>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
}

/** Back-compat wrapper delegating directly to the upgraded unified `OrchestrationInspector`. */
export function DescendantInspector(props: DescendantInspectorProps) {
	return <OrchestrationInspector {...props} />;
}
