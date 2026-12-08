import { isLiveStatus, type ProcessInfo } from "./types.ts";

export const TAIL_LINES = 20;
const MAX_LINE_CHARS = 300;

export function duration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	const sec = ms / 1000;
	if (sec < 10) return `${Math.round(sec * 10) / 10}s`;
	if (sec < 60) return `${Math.round(sec)}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m ${String(Math.floor(sec % 60)).padStart(2, "0")}s`;
	return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
}

export const isLive = (process: ProcessInfo): boolean => isLiveStatus(process.status);
export const uptime = (process: ProcessInfo, now = Date.now()): string => duration((process.endedAt ?? now) - process.startedAt);
export const exitDescription = (p: ProcessInfo): string => (p.signal ? `signal ${p.signal}` : p.exitCode !== undefined && p.exitCode !== null ? `code ${p.exitCode}` : "");
export const tail = (lines: string[]): string[] => lines.slice(-TAIL_LINES).map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));

export function table(rows: string[][]): string {
	const widths = rows[0]!.map((_, col) => Math.max(...rows.map((row) => row[col]!.length)));
	return rows.map((row) => row.map((cell, col) => cell.padEnd(widths[col]!)).join("  ").trimEnd()).join("\n");
}

export function processTable(processes: ProcessInfo[], now = Date.now()): string {
	if (processes.length === 0) return "No processes.";
	return table([
		["NAME", "ID", "STATUS", "PID", "UPTIME", "URLS", "EXIT"],
		...processes.map((p) => [p.name, p.id, p.status, p.pid === undefined ? "-" : String(p.pid), uptime(p, now), p.urls.join(" ") || "-", exitDescription(p) || "-"]),
	]);
}

export const quoteTail = (lines: string[]): string => tail(lines).map((line) => `  ${line}`).join("\n");
