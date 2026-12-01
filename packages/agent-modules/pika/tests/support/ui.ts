import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";

export const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
export const colorTheme = { fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`, bold: (text: string) => `\x1b[1m${text}\x1b[22m` } as unknown as Theme;
export const styledTheme = { fg: (_color: string, text: string) => `\x1b[32m${text}\x1b[0m`, bold: (text: string) => `\x1b[1m${text}\x1b[22m` } as unknown as Theme;

export const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

/** A UI context that records notifications and footer statuses; every other method is a no-op. */
export class RecordingUI {
	readonly notes: { message: string; type?: string }[] = [];
	/** The current statuses set, by key; a cleared one is gone. */
	readonly statuses = new Map<string, string>();
	/** Every `setStatus` call, in order. */
	readonly statusHistory: [string, string | undefined][] = [];
	get last() { return this.notes.at(-1); }
	get messages() { return this.notes.map((note) => note.message); }
	status(key = "pika-memory"): string | undefined { return this.statuses.get(key); }
	context(): ExtensionUIContext {
		const methods: Partial<ExtensionUIContext> = {
			notify: (message, type) => { this.notes.push({ message, type }); },
			setStatus: (key, text) => {
				this.statusHistory.push([key, text]);
				if (text === undefined) this.statuses.delete(key);
				else this.statuses.set(key, text);
			},
		};
		return new Proxy(methods, {
			get: (target, name) => name in target ? target[name as keyof ExtensionUIContext] : name === "then" ? undefined : () => undefined,
		}) as ExtensionUIContext;
	}
}

/** A UI context whose headless dialogs answer from scripts and which records what pika showed. */
export class ScriptedUI {
	readonly notes: { message: string; type?: string }[] = [];
	readonly prompts: { title: string; placeholder?: string }[] = [];
	readonly selects: { title: string; options: string[] }[] = [];
	/** Answers to `input`, in order; undefined cancels. */
	inputs: (string | undefined)[] = [];
	/** Answers to `select`, in order; undefined cancels. */
	choices: (string | undefined)[] = [];

	get messages(): string[] { return this.notes.map((note) => note.message); }
	get last(): { message: string; type?: string } | undefined { return this.notes.at(-1); }

	context(): ExtensionUIContext {
		const methods: Partial<ExtensionUIContext> = {
			notify: (message, type) => { this.notes.push({ message, type }); },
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
		};
		return new Proxy(methods, {
			get: (target, name) => name in target ? target[name as keyof ExtensionUIContext] : name === "then" ? undefined : () => undefined,
		}) as ExtensionUIContext;
	}
}
