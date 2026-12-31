/**
 * Connects live clients to an authority: greeting, commands, presence, and events, for every type of document.
 * Holds nothing that must survive: a hibernated Durable Object builds it again.
 */
import type { SharedAuthority, SharedEvent } from "./authority-base.ts";
import { fromBase64, toBase64 } from "./encoding.ts";
import { encodeProposal, type ProposalEntry } from "./proposals.ts";
import type { AgentRef, CommentBatch, DocAnchor, JsonValue } from "./types.ts";
import { DocumentError } from "./types.ts";
import {
	type AgentPresence, CLOSE_MALFORMED, type ClientMessage, decodeFrame, encodeFrame, type Frame, FRAME_AWARENESS, FRAME_PROPOSAL, FRAME_UPDATE, type ServerMessage, toWireError, WIRE_VERSION,
} from "./wire.ts";

const AGENT_PRESENCE_MS = 60_000;

export function proposalFrame(id: string, entry?: ProposalEntry) {
	return encodeFrame({ kind: FRAME_PROPOSAL, n: entry?.edit.revision ?? 0, changeId: id, payload: encodeProposal(entry) });
}

/** The request that delivers a batch is the server's own business, and large. */
const publicBatch = ({ frozenPayload: _frozenPayload, ...batch }: CommentBatch): CommentBatch => batch;

export interface HubConnection {
	send(data: string | Uint8Array): void;
	close(code: number, reason: string): void;
	/** Awareness id after a successful hello. The host keeps it across hibernation. */
	clientId: number | undefined;
	/** What the hub of a table must find again after hibernation: JSON of at most 8,000 bytes. A host that never hibernates may ignore it. */
	kept?: JsonValue | undefined;
}
/** What every hub needs of its authority. */
export type HubAuthority = Pick<SharedAuthority<unknown>, "summary" | "threads" | "changes" | "batches" | "execute" | "setOwnerZone"> & {
	proposalEntries(): Iterable<ProposalEntry> & { hasOpen: boolean };
};

export interface HubOptions<A> {
	authority: () => A;
	/** Those that are open, whether or not they said hello. */
	connections: () => Iterable<HubConnection>;
	now: () => number;
}

export abstract class SharedHub<A extends HubAuthority> {
	protected readonly authority: () => A;
	protected readonly now: () => number;
	readonly #connections: () => Iterable<HubConnection>;
	#agents = new Map<string, AgentPresence>();

	constructor({ authority, connections, now }: HubOptions<A>) {
		this.authority = authority;
		this.#connections = connections;
		this.now = now;
	}

	// ------------------------------------------------------------------ what the type adds

	/** Goes into `hello`. */
	protected readonly features: readonly string[] | undefined = undefined;
	/** The Yjs document of the connection: its state vector, and what a client with `vector` lacks. */
	protected abstract content(vector: Uint8Array): { vector: Uint8Array; missing: Uint8Array };
	protected abstract applyUpdate(connection: HubConnection, bytes: Uint8Array): unknown;
	/** Between `hello` and the first frame, after which the client is live. */
	protected welcome(_connection: HubConnection): void {}
	/** Messages that only this type has. Unknown ones of newer clients are ignored (COMPATIBILITY.md §1.2). */
	protected receiveMessage(_connection: HubConnection, _message: ClientMessage): void {}
	/** Frames that only this type has. */
	protected receiveFrame(_connection: HubConnection, _frame: Frame): void {}

	// ------------------------------------------------------------------ to the clients

	protected tell(connection: HubConnection, message: ServerMessage): void {
		connection.send(JSON.stringify(message));
	}
	/** Everybody who said hello, but `source`. */
	protected others(source: unknown): HubConnection[] {
		return [...this.#connections()].filter((c) => c !== source && c.clientId !== undefined);
	}
	protected publishShared(event: SharedEvent): void {
		const told = event.type === "batch" ? { ...event, batch: publicBatch(event.batch) } : event;
		const text = JSON.stringify({ t: "event", event: told } satisfies ServerMessage);
		for (const c of this.others(undefined)) c.send(text);
	}
	showAgent(agent: AgentRef, anchor?: DocAnchor): void {
		const clientId = `agent:${agent.conversationId ?? agent.sessionId}`;
		const presence: AgentPresence = {
			entry: { clientId, author: { kind: "agent", agent }, label: agent.name, ...(anchor && { anchor }) },
			until: this.now() + AGENT_PRESENCE_MS,
		};
		this.#agents.set(clientId, presence);
		for (const c of this.others(undefined)) this.tell(c, { t: "agent", agent: presence });
	}

	// ------------------------------------------------------------------ from the clients

	receive(connection: HubConnection, data: string | Uint8Array): void {
		try {
			if (typeof data === "string") this.#receiveText(connection, data);
			else this.#receiveBytes(connection, data);
		} catch (error) {
			if (!(error instanceof DocumentError)) throw error;
			connection.close(CLOSE_MALFORMED, error.message.slice(0, 120));
		}
	}

	#receiveText(connection: HubConnection, data: string): void {
		let message: ClientMessage;
		try {
			message = JSON.parse(data) as ClientMessage;
		} catch {
			throw new DocumentError("invalid_request", "Malformed message");
		}
		if (message?.t === "ping") return this.tell(connection, { t: "pong" });
		if (message?.t === "hello") return this.#hello(connection, message);
		if (connection.clientId === undefined) throw new DocumentError("invalid_request", "Expected hello");
		if (message?.t !== "command") {
			if (typeof message?.t === "string") this.receiveMessage(connection, message);
			return;
		}
		const { n, id, command } = message;
		const entryId = typeof id === "string" && id.length > 0 && id.length <= 128 ? id : undefined;
		this.answer(connection, n, () => this.authority().execute(command, entryId));
	}

	/** Sends the result as `ack`, or a refusal as `nack`. */
	protected answer(connection: HubConnection, n: number, run: () => unknown): void {
		let answer: ServerMessage;
		try {
			const result = run();
			answer = { t: "ack", n, ...(result !== undefined && { result: result as never }) };
		} catch (error) {
			answer = { t: "nack", n, ...toWireError(error) };
		}
		this.tell(connection, answer);
	}

	#hello(connection: HubConnection, message: Extract<ClientMessage, { t: "hello" }>): void {
		if (message.wire !== WIRE_VERSION || !Number.isSafeInteger(message.clientId) || typeof message.vector !== "string") {
			throw new DocumentError("invalid_request", "Unsupported hello");
		}
		const authority = this.authority();
		let content: { vector: Uint8Array; missing: Uint8Array };
		try {
			content = this.content(fromBase64(message.vector));
		} catch {
			throw new DocumentError("invalid_request", "Malformed state vector");
		}
		connection.clientId = message.clientId;
		authority.setOwnerZone(message.timeZone);
		const now = this.now();
		for (const [id, agent] of this.#agents) if (agent.until <= now) this.#agents.delete(id);
		const proposals = authority.proposalEntries();
		this.tell(connection, {
			t: "hello",
			...(proposals.hasOpen && { hasOpenProposals: true }),
			wire: WIRE_VERSION,
			vector: toBase64(content.vector),
			summary: authority.summary(),
			threads: authority.threads(),
			changes: authority.changes(),
			batches: authority.batches().map(publicBatch),
			agents: [...this.#agents.values()],
			...(this.features && { features: [...this.features] }),
		});
		this.welcome(connection);
		connection.send(encodeFrame({ kind: FRAME_UPDATE, n: 0, payload: content.missing }));
		for (const entry of proposals) connection.send(proposalFrame(entry.edit.id, entry));
		for (const c of this.others(connection)) this.tell(c, { t: "who" });
	}

	#receiveBytes(connection: HubConnection, data: Uint8Array): void {
		if (connection.clientId === undefined) throw new DocumentError("invalid_request", "Expected hello");
		const frame = decodeFrame(data);
		if (frame.kind === FRAME_UPDATE) {
			const payload = frame.payload.slice();
			this.answer(connection, frame.n, () => this.applyUpdate(connection, payload));
		} else if (frame.kind === FRAME_AWARENESS) for (const c of this.others(connection)) c.send(data);
		else this.receiveFrame(connection, frame);
	}

	/** Call after the connection left the list of connections. */
	left(connection: HubConnection): void {
		if (connection.clientId === undefined) return;
		for (const c of this.others(connection)) this.tell(c, { t: "gone", clientId: connection.clientId });
	}
}
