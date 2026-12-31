import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createAgentHostContext, type AgentHostContext } from "../host-context.ts";
import { registerProcesses } from "./src/extension.ts";
import { createProcessManager } from "./src/manager.ts";

export {
	controlProcess,
	DEFAULT_LOG_TAIL_BYTES,
	MAX_LOG_TAIL_BYTES,
	ProcessControlError,
	tailUtf8Bytes,
	type ProcessControlAction,
	type ProcessControlErrorCode,
	type ProcessControlInput,
	type ProcessControlOutcome,
} from "./src/control.ts";
export { createProcessesState, sharedState, withUserStop, type SharedState } from "./src/state.ts";

export function createModule(host: AgentHostContext = createAgentHostContext()): ExtensionFactory {
	return function processes(pi: ExtensionAPI): void {
		registerProcesses(pi, createProcessManager, host);
	};
}

export default function processes(pi: ExtensionAPI): void {
	registerProcesses(pi, createProcessManager);
}
