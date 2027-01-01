/** What a document object needs of its content, whatever the type: one implementation per kind of content. */
import type { ScriptAnswer, ScriptCall } from "@pika/docs-script/contract";
import type { AgentChange, AgentOp, AgentRef, Author, CsvCommit, ModuleAssets, ReadRequest, ReadResult, DocumentOutputReport } from "@pika/documents";
import type { AgentOutputView, SharedAuthority } from "@pika/documents/authority";
import type { HubConnection, HubOptions, SharedHub } from "@pika/documents/hub";
import type { CsvExport, ImportResult } from "@pika/documents/table";
import type * as Y from "yjs";

export interface HostContext extends Pick<HubOptions<never>, "connections" | "now"> {
	storage: DurableObjectStorage;
	/** Something changed that the library shows. */
	changed(): void;
}
export interface NewDocument {
	id: string;
	title: string;
	source?: string;
	author?: Author;
}
export interface AgentEdit {
	agent: AgentRef;
	turnId: string;
	changeId: string;
	ops: AgentOp[];
	proposal?: string;
}

/** Files of the owner that are read into the document, or written from it. */
export interface CsvHost {
	/** Afterwards the alarm must come at `nextExpiry`. */
	receive(importId: string, index: number, bytes: Uint8Array): void;
	commit(importId: string, input: CsvCommit): Promise<ImportResult>;
	cancel(importId: string): Promise<void>;
	nextExpiry(): number | undefined;
	/** Reads on only when the reader asks. */
	export(input: CsvExport): ReadableStream<Uint8Array>;
}

export interface DocumentHost {
	readonly authority: Pick<SharedAuthority<unknown>, "summary" | "execute" | "listVersions" | "agentComments" | "agentReply" | "ownerZone" | "threads" | "batches">;
	readonly hub: Pick<SharedHub<never>, "showAgent"> & {
		receive(connection: HubConnection, data: string | Uint8Array): void;
		left(connection: HubConnection): void;
	};

	/** `scripts`: the agent has `document_script`. */
	agentRead(request: ReadRequest, scripts: boolean, agent: AgentRef): ReadResult & { help: string; seen?: number };
	/** `open` gives the host again after an await, when the document may be gone or loaded anew. */
	runScript(input: ScriptCall, open: () => this, assertAllowed?: () => void): Promise<ScriptAnswer>;
	agentEdit(input: AgentEdit): { change: AgentChange; output: string };

	versionState(id: string): Uint8Array;
	exportAs(format: string, assets: ModuleAssets): Promise<{ bytes: Uint8Array; mimeType: string; extension: string }>;
	/** Of types that a machine of the owner compiles. All three refuse the others. */
	requireOutput(): void;
	setOutputReport(report: DocumentOutputReport): void;
	agentOutput(): AgentOutputView;
	/** What a picture is drawn from. */
	pictureState(): Uint8Array;

	/** Only of types that have it. */
	readonly csv?: CsvHost;

	/** Live Yjs document for Yjs-backed document types; absent for tables. */
	liveDoc?(): Y.Doc;
	/** The live Markdown of a text document. Other types have no links that the library lists. */
	liveMarkdown?(): string | undefined;
	/** Work that nobody waits for. Returns when to come again, in milliseconds since 1970. */
	maintain(): Promise<number | undefined>;
	/** The object lets go of the document, while its storage is still there. */
	close(): void;
}

export interface DocumentKind {
	/** How an agent without scripts edits it. */
	readonly help: string;
	readonly takesSource: boolean;
	/** Of a new document. For its creator it is what a read gives as `seen`. */
	readonly firstRevision: number;
	/** Writes the new document. The caller opens it afterwards. */
	create(context: HostContext, input: NewDocument): void;
	open(context: HostContext): DocumentHost;
}
