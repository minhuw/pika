import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerProcesses } from "./src/extension.ts";
import { createProcessManager } from "./src/manager.ts";

export default function processes(pi: ExtensionAPI): void {
	registerProcesses(pi, createProcessManager);
}
