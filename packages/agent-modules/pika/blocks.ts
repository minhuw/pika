import { createHash } from "node:crypto";
import { isRecord } from "./util.ts";

const LONG_STRING = 2048;

export interface SplitPayload { skeleton: unknown; blocks: string[]; data: Map<string, string> }
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Splits top-level array elements and top-level strings over 2048 chars into content-addressed blocks. */
export function splitPayload(payload: unknown): SplitPayload {
	const blocks: string[] = [];
	const data = new Map<string, string>();
	const add = (text: string) => {
		const hash = sha256(text);
		if (!data.has(hash)) { data.set(hash, text); blocks.push(hash); }
		return hash;
	};
	if (!isRecord(payload)) return { skeleton: payload ?? null, blocks, data };
	const skeleton: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(payload)) {
		if (Array.isArray(value)) skeleton[key] = value.map((el) => ({ $pika: add(JSON.stringify(el)) }));
		else if (typeof value === "string" && value.length > LONG_STRING) skeleton[key] = { $pika: add(value), $type: "string" };
		else skeleton[key] = value;
	}
	return { skeleton, blocks, data };
}
