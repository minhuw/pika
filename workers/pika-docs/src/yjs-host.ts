/** Documents whose content is a Yjs document. */
import type { ScriptAnswer, ScriptCall } from "@pika/docs-script/contract";
import { scriptHelp } from "@pika/docs-script/reference";
import { type AgentRef, DocumentError, type DocumentOutputReport, type DocumentTypeModule, type ModuleAssets, type ReadRequest } from "@pika/documents";
import { type AgentOutputView, DocumentAuthority } from "@pika/documents/authority";
import { DocumentHub } from "@pika/documents/hub";
import type * as Y from "yjs";
import type { AgentEdit, DocumentHost, DocumentKind, HostContext, NewDocument } from "./host.ts";
import { createSqlStorage } from "./sql-storage.ts";

export type RunYjsScript = (open: () => DocumentAuthority, input: ScriptCall) => Promise<ScriptAnswer>;

const optionsOf = (module: DocumentTypeModule, { storage, now }: HostContext, emit: DocumentHub["publish"]) => ({ storage: createSqlStorage(storage), module, now, emit });

class YjsHost implements DocumentHost {
	readonly hub: DocumentHub;
	readonly #module: DocumentTypeModule;
	readonly #context: HostContext;
	readonly #run: RunYjsScript;
	#authority: DocumentAuthority | undefined;

	constructor(module: DocumentTypeModule, context: HostContext, run: RunYjsScript) {
		this.#module = module;
		this.#context = context;
		this.#run = run;
		this.hub = new DocumentHub({ authority: () => this.authority, connections: context.connections, now: context.now });
	}
	/** Loaded when it is needed: closing a connection needs no content. */
	get authority(): DocumentAuthority {
		this.#authority ??= new DocumentAuthority(
			optionsOf(this.#module, this.#context, (event) => {
				if (event.type === "update" || event.type === "summary") this.#context.changed();
				this.hub.publish(event);
			}),
		);
		return this.#authority;
	}

	agentRead(request: ReadRequest, scripts: boolean, agent: AgentRef) {
		const { authority } = this;
		const guide = scripts && scriptHelp(this.#module.type);
		const result = authority.agentRead(request, agent);
		return {
			...result,
			help: guide || this.#module.help,
			...(guide && !request.address && !request.cursor && !result.next && !request.options?.outline && { seen: authority.revision }),
		};
	}
	runScript(input: ScriptCall, open: () => this, assertAllowed?: () => void): Promise<ScriptAnswer> {
		return this.#run(() => {
			assertAllowed?.();
			return open().authority;
		}, input);
	}
	agentEdit(input: AgentEdit) {
		return this.authority.applyAgentEdit(input);
	}

	versionState(id: string): Uint8Array {
		return this.authority.versionState(id);
	}
	async exportAs(format: string, assets: ModuleAssets) {
		const { exportFormats } = this.#module;
		if (!exportFormats.includes(format)) throw new DocumentError("invalid_request", `This document exports as: ${exportFormats.join(", ") || "nothing here"}`);
		return this.#module.export(this.authority.doc, format, assets);
	}
	requireOutput(): void {
		this.authority.requireOutput();
	}
	setOutputReport(report: DocumentOutputReport): void {
		this.authority.setOutputReport(report);
	}
	agentOutput(): AgentOutputView {
		return this.authority.agentOutput();
	}
	pictureState(): Uint8Array {
		return this.authority.encodeState();
	}

	liveDoc(): Y.Doc {
		return this.authority.doc;
	}
	liveMarkdown(): string | undefined {
		if (this.#module.type !== "text") return undefined;
		const root = Object.keys(this.#module.roots).find((name) => this.#module.roots[name] === "text");
		if (root === undefined) throw new Error("The text type has no text");
		return this.authority.doc.getText(root).toString();
	}
	async maintain(): Promise<undefined> {}
	close(): void {
		this.#authority?.destroy();
		this.#authority = undefined;
	}
}

export const yjsKind = (module: DocumentTypeModule, run: RunYjsScript): DocumentKind => ({
	help: module.help,
	takesSource: true,
	firstRevision: 0,
	create: (context: HostContext, input: NewDocument) => DocumentAuthority.create(optionsOf(module, context, () => {}), input).destroy(),
	open: (context) => new YjsHost(module, context, run),
});
