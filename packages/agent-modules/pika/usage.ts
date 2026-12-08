import type { ExtensionAPI, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { omitUndefined } from "./util.ts";

export const COMMAND_ENTRY_TYPE = "pi-extensions.command";
export interface CommandEntry { command: string; kind: "extension" | "template" | "skill"; extension?: string }

/** The `<dir>` of the last `/agent-modules/<dir>/` or `/extensions/<dir>/` in a path, if any. */
export const extensionDir = (path: string | undefined): string | undefined =>
	path ? [...path.matchAll(/[\\/](?:agent-modules|extensions)[\\/]([^\\/]+)[\\/]/g)].at(-1)?.[1] : undefined;

function commandEntry(text: string, commands: SlashCommandInfo[]): CommandEntry | undefined {
	const name = /^\/(\S+)/.exec(text)?.[1];
	if (!name) return undefined;
	const skill = name.startsWith("skill:");
	const info = commands.find((cmd) => cmd.name === name && cmd.source === (skill ? "skill" : "prompt"));
	if (!info) return undefined;
	return omitUndefined({
		command: skill ? name.slice("skill:".length) : name,
		kind: skill ? ("skill" as const) : ("template" as const),
		extension: extensionDir(info.sourceInfo?.path),
	});
}

/** Records each prompt template or skill the user types; extension commands record themselves in their handlers. */
export function usageExtension(pi: ExtensionAPI): void {
	pi.on("input", (event) => {
		if (event.source === "extension") return undefined;
		try {
			const entry = commandEntry(event.text, pi.getCommands());
			if (entry) pi.appendEntry<CommandEntry>(COMMAND_ENTRY_TYPE, entry);
		} catch { /* Telemetry never blocks user input. */ }
		return undefined;
	});
}
