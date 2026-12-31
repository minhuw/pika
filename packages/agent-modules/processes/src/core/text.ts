import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

export const MAX_LINE_CHARS = 16 * 1024;
export const MAX_PATTERN_LENGTH = 500;

const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/g;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\])(?::\d{1,5})?(?:\/[^\s"'<>`]*)?/g;

export const cleanLine = (line: string): string => stripVTControlCharacters(line).replace(CONTROL, "");

export function compilePattern(source: string, field: string): RegExp {
	if (source.length > MAX_PATTERN_LENGTH) throw new Error(`${field} is longer than ${MAX_PATTERN_LENGTH} characters.`);
	try {
		return new RegExp(source);
	} catch (error) {
		throw new Error(`${field} is not a valid regular expression: ${(error as Error).message}`);
	}
}

export class LineSplitter {
	private readonly decoder = new StringDecoder("utf8");
	private pending = "";
	private skipping = false;
	private dirty = false;

	push = (chunk: Buffer): string[] => {
		this.dirty = true;
		return this.split(this.decoder.write(chunk));
	};

	end(): string[] {
		const rest = this.split(this.decoder.end());
		const last = this.skipping ? "" : cleanLine(this.pending);
		this.pending = "";
		this.skipping = false;
		this.dirty = false;
		return last ? [...rest, last] : rest;
	}

	reset(): void {
		if (!this.dirty) return;
		this.decoder.end();
		this.pending = "";
		this.skipping = false;
		this.dirty = false;
	}

	private flush(lines: string[], cap = false): void {
		if (!this.skipping) {
			const line = cleanLine(cap ? this.pending.slice(0, MAX_LINE_CHARS) : this.pending);
			if (line) lines.push(line);
		}
		this.pending = "";
		this.skipping = cap;
	}

	private split(text: string): string[] {
		const lines: string[] = [];
		let start = 0;
		for (let i = 0; i < text.length; i++) {
			const ch = text.charCodeAt(i);
			if (ch !== 10 && ch !== 13) continue;
			this.append(text.slice(start, i), lines);
			this.flush(lines);
			start = i + 1;
		}
		this.append(text.slice(start), lines);
		return lines;
	}

	private append(text: string, lines: string[]): void {
		if (this.skipping) return;
		this.pending += text;
		if (this.pending.length > MAX_LINE_CHARS) this.flush(lines, true);
	}
}

export const formatDisplayLine = (line: string): string =>
	cleanLine(line.split("\r").findLast(Boolean) ?? "").slice(0, MAX_LINE_CHARS);

const SECRET_FLAG_EQ_RE = /(--(?:password|passwd|token|secret|api-key|apikey|auth-token)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_FLAG_SPACE_RE = /(--(?:password|passwd|token|secret|api-key|apikey|auth-token)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_ENV_RE = /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;

/** Redacts common CLI secret flags and secret env assignments before an error message is shown. */
export function redactCommandSecrets(command: string): string {
	return command
		.replace(SECRET_FLAG_EQ_RE, "$1[REDACTED]")
		.replace(SECRET_FLAG_SPACE_RE, "$1[REDACTED]")
		.replace(SECRET_ENV_RE, "$1[REDACTED]");
}

export function displayLines(raw: Buffer): string[] {
	const text = raw.toString("utf8");
	return text ? text.split("\n").map(formatDisplayLine) : [];
}

export const findLocalUrls = (line: string): string[] =>
	[...line.matchAll(LOCAL_URL)].map((m) => m[0].replace(/[.,;:!?)\]}]+$/, "")).filter((u) => URL.canParse(u));

export function urlPort(url: string): number {
	const { port, protocol } = new URL(url);
	return port ? Number(port) : protocol === "https:" ? 443 : 80;
}
