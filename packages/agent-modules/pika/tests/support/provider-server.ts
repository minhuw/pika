import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedToolCall { id?: string; name: string; arguments: Record<string, unknown> }
export type ScriptedReply = string | { text?: string; toolCalls?: ScriptedToolCall[] };
export type Responder = (body: Record<string, unknown>, index: number) => ScriptedReply | undefined;

/** OpenAI chat-completions endpoint recording each raw request body and streaming a text/tool-call reply. */
export class MockProvider {
	readonly bodies: string[] = [];
	readonly responseIds: string[] = [];
	hold = false;
	respond?: Responder;
	private server?: Server;
	private count = 0;
	port = 0;

	get baseUrl(): string { return `http://127.0.0.1:${this.port}/v1`; }

	async start(): Promise<this> {
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const raw = Buffer.concat(chunks).toString("utf8");
				const index = this.bodies.length;
				this.bodies.push(raw);
				const id = `chatcmpl-${++this.count}`;
				this.responseIds.push(id);
				let reply: ScriptedReply | undefined;
				try { reply = this.respond?.(JSON.parse(raw) as Record<string, unknown>, index); } catch (e) { reply = `responder failed: ${(e as Error).message}`; }
				const { text, toolCalls = [] } = typeof reply === "string" ? { text: reply } : reply ?? { text: `reply ${this.count}` };
				const chunk = (delta: unknown, finish: string | null, extra: Record<string, unknown> = {}) =>
					`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(chunk({ role: "assistant", content: text ?? "" }, null));
				if (this.hold) return;
				toolCalls.forEach((call, pos) => {
					res.write(chunk({ tool_calls: [{ index: pos, id: call.id ?? `call_${this.count}_${pos}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, null));
				});
				res.write(chunk({}, toolCalls.length ? "tool_calls" : "stop", { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
				res.end("data: [DONE]\n\n");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		this.port = (server.address() as AddressInfo).port;
		this.server = server;
		return this;
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		server?.closeAllConnections();
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
