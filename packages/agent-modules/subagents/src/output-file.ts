/**
 * output-file.ts — Streaming JSONL output files for subagent transcripts and per-session task dirs.
 */

import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";

let outputTranscriptDefault = true;

export function getOutputTranscriptDefault(): boolean {
	return outputTranscriptDefault;
}
export function setOutputTranscriptDefault(b: boolean): void {
	outputTranscriptDefault = b;
}

/** Encode a cwd path into a filesystem-safe directory name (POSIX, Windows, UNC). */
export function encodeCwd(cwd: string): string {
	return cwd
		.replace(/[/\\]/g, "-")
		.replace(/^[A-Za-z]:-/, "")
		.replace(/^-+/, "");
}

/** Per-session scratch directory (`/tmp/pi-subagents-<uid>/<encoded-cwd>/<sessionId>/tasks`). */
export function sessionTaskDir(cwd: string, sessionId: string): string {
	const root = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	try {
		chmodSync(root, 0o700);
	} catch (err) {
		if (process.platform !== "win32") throw err;
	}
	const dir = join(root, encodeCwd(cwd), sessionId, "tasks");
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function createOutputFilePath(cwd: string, agentId: string, sessionId: string): string {
	return join(sessionTaskDir(cwd, sessionId), `${agentId}.output`);
}

/** Create `path` if missing without truncating existing turns. */
export function ensureOutputFile(path: string): void {
	try {
		appendFileSync(path, "", "utf-8");
	} catch {
		/* best-effort */
	}
}

export function writeInitialEntry(path: string, agentId: string, prompt: string, cwd: string): void {
	const entry = {
		isSidechain: true,
		agentId,
		type: "user",
		message: { role: "user", content: prompt },
		timestamp: new Date().toISOString(),
		cwd,
	};
	writeFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
}

/** Subscribe to session events and stream new messages to `path` as JSONL, returning a flush+unsubscribe fn. */
export function streamToOutputFile(session: AgentSession, path: string, agentId: string, cwd: string, startIndex?: number): () => void {
	let writtenCount = startIndex;

	const flush = () => {
		const messages = session.messages;
		if (writtenCount === undefined) {
			const promptIdx = messages.findIndex((m) => m.role === "user");
			if (promptIdx === -1) return;
			writtenCount = promptIdx + 1;
		}
		while (writtenCount < messages.length) {
			const msg = messages[writtenCount++];
			if (msg.role === "system") continue;
			const entry = {
				isSidechain: true,
				agentId,
				type: msg.role === "assistant" ? "assistant" : msg.role === "user" ? "user" : "toolResult",
				message: msg,
				timestamp: new Date().toISOString(),
				cwd,
			};
			try {
				appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
			} catch {
				/* ignore write errors */
			}
		}
	};

	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "turn_end" || event.type === "compaction_start") flush();
		if (event.type === "compaction_end" && !event.aborted && event.result) {
			queueMicrotask(() => {
				writtenCount = session.messages.length;
			});
		}
	});

	return () => {
		flush();
		unsubscribe();
	};
}
