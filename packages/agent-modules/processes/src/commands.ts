// `/ps`: headless process command — pick a process, show its last lines via notify, restart, stop, or clear finished.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { cleanLine } from "./core/text.ts";
import { exitDescription, isLive, processTable } from "./format.ts";
import { withUserStop } from "./state.ts";
import type { ProcessInfo, ProcessManager } from "./types.ts";

export const LOG_LINES = 100;
export const CLEAR = "Clear finished";
export const ACTIONS = { logs: "Logs", restart: "Restart", stop: "Stop" } as const;

export function processLabel(process: ProcessInfo): string {
	const exit = exitDescription(process);
	return [process.name, process.id, process.status + (exit ? ` (${exit})` : ""), process.pid === undefined ? "" : `pid ${process.pid}`, ...process.urls]
		.filter(Boolean)
		.join("  ");
}

async function showLogs(ctx: ExtensionCommandContext, manager: ProcessManager, process: ProcessInfo): Promise<void> {
	const read = await manager.logs(process.id, { tail: LOG_LINES });
	const lines = read.lines.map(cleanLine);
	const title = `${process.name} · ${process.logPath}`;
	ctx.ui.notify(`${title}\n${lines.join("\n") || "(no output)"}`, "info");
}

export function registerPsCommand(pi: ExtensionAPI, manager: () => ProcessManager): void {
	pi.registerCommand("ps", {
		description: "Managed processes: logs, restart, stop, clear finished",
		handler: async (_args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "ps", kind: "extension", extension: "processes" });
			const processes = manager().list();
			if (!ctx.hasUI) {
				ctx.ui.notify(processTable(processes), "info");
				return;
			}
			if (processes.length === 0) {
				ctx.ui.notify("No managed processes.", "info");
				return;
			}
			const labels = processes.map(processLabel);
			const options = processes.some((p) => !isLive(p)) ? [...labels, CLEAR] : labels;
			const picked = await ctx.ui.select("Processes", options);
			if (picked === undefined) return;
			if (picked === CLEAR) {
				const count = manager().clear();
				ctx.ui.notify(`Cleared ${count} finished process${count === 1 ? "" : "es"}.`, "info");
				return;
			}
			const process = processes[labels.indexOf(picked)]!;
			const actions = isLive(process) ? [ACTIONS.logs, ACTIONS.restart, ACTIONS.stop] : [ACTIONS.logs, ACTIONS.restart];
			const action = await ctx.ui.select(processLabel(process), actions);
			if (action === ACTIONS.logs) await showLogs(ctx, manager(), process);
			else if (action === ACTIONS.restart) {
				const restarted = await withUserStop(process.id, () => manager().restart(process.id));
				ctx.ui.notify(`Restarted ${restarted.name} (pid ${restarted.pid ?? "-"}).`, "info");
			} else if (action === ACTIONS.stop) {
				if (!(await ctx.ui.confirm("Stop process", `Stop ${process.name} (${process.command})?`))) return;
				const result = await withUserStop(process.id, () => manager().stop(process.id));
				ctx.ui.notify(`${process.name}: ${result.outcome}.`, result.outcome === "stuck" ? "error" : "info");
			}
		},
	});
}
