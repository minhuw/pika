import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";

export const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;
export const colorTheme = { fg: (_c: string, t: string) => `\x1b[36m${t}\x1b[39m`, bold: (t: string) => `\x1b[1m${t}\x1b[22m` } as unknown as Theme;
export const styledTheme = { fg: (_c: string, t: string) => `\x1b[32m${t}\x1b[0m`, bold: (t: string) => `\x1b[1m${t}\x1b[22m` } as unknown as Theme;
export const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

const proxyUI = (methods: Partial<ExtensionUIContext>): ExtensionUIContext =>
	new Proxy(methods, { get: (target, name) => (name in target ? target[name as keyof ExtensionUIContext] : name === "then" ? undefined : () => undefined) }) as ExtensionUIContext;

abstract class BaseUI {
	readonly notes: { message: string; type?: string }[] = [];
	get last() { return this.notes.at(-1); }
	get messages() { return this.notes.map((n) => n.message); }
	protected notify: ExtensionUIContext["notify"] = (message, type) => { this.notes.push({ message, type }); };
}

/** Records notifications and footer statuses; every other method is a no-op. */
export class RecordingUI extends BaseUI {
	readonly statuses = new Map<string, string>();
	readonly statusHistory: [string, string | undefined][] = [];
	status(key = "pika-memory"): string | undefined { return this.statuses.get(key); }
	context(): ExtensionUIContext {
		return proxyUI({
			notify: this.notify,
			setStatus: (key, text) => {
				this.statusHistory.push([key, text]);
				if (text === undefined) this.statuses.delete(key);
				else this.statuses.set(key, text);
			},
		});
	}
}

/** Answers headless input/select dialogs from scripts and records what pika showed. */
export class ScriptedUI extends BaseUI {
	readonly prompts: { title: string; placeholder?: string }[] = [];
	readonly selects: { title: string; options: string[] }[] = [];
	inputs: (string | undefined)[] = [];
	choices: (string | undefined)[] = [];
	context(): ExtensionUIContext {
		return proxyUI({
			notify: this.notify,
			input: async (title, placeholder) => {
				this.prompts.push({ title, placeholder });
				if (!this.inputs.length) throw new Error(`unexpected prompt: ${title}`);
				return this.inputs.shift();
			},
			select: async (title, options) => {
				this.selects.push({ title, options });
				if (!this.choices.length) throw new Error(`unexpected select: ${title}`);
				return this.choices.shift();
			},
		});
	}
}
