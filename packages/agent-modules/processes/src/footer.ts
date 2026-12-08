import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessInfo, ProcessManager, ProcessStatus } from "./types.ts";

export const CHANGED = "processes:changed";
export const REQUEST_LIST = "processes:request:list";

export type FooterStatus = "running" | "terminating" | "exited" | "killed";

const STATUS_MAP: Record<ProcessStatus, FooterStatus> = {
	starting: "running", running: "running", ready: "running", stopping: "terminating", exited: "exited", stopped: "killed",
};

export const footerProcess = (process: ProcessInfo): Omit<ProcessInfo, "status"> & { status: FooterStatus; success: boolean } => ({
	...process,
	status: STATUS_MAP[process.status],
	success: process.status === "exited" && process.exitCode === 0,
});

export function serveFooter(events: ExtensionAPI["events"], manager: () => ProcessManager | undefined): () => void {
	return events.on(REQUEST_LIST, (data) => {
		const { reply } = data as { reply?: unknown };
		if (typeof reply !== "function") throw new Error(`${REQUEST_LIST} needs a reply function.`);
		reply((manager()?.list() ?? []).filter((process) => !process.attached).map(footerProcess));
	});
}

export const announceChange = (events: ExtensionAPI["events"]): void => events.emit(CHANGED, {});
