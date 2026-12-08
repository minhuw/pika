import { readFileSync } from "node:fs";
import { join } from "node:path";
import { piDataDir } from "./paths.ts";

export const CONFIG_FILE_NAME = "pi-fff.json";
export const VALID_MODES = ["tools-and-ui", "tools-only", "override"] as const;

export type FffMode = (typeof VALID_MODES)[number];

export interface FffConfig {
	$schema?: string;
	mode?: FffMode;
	frecencyDbPath?: string;
	historyDbPath?: string;
	enableFsRootScanning?: boolean;
	enableHomeDirScanning?: boolean;
	warnOnHomeDirScan?: boolean;
	followSymlinks?: boolean;
}

const STRING_KEYS = ["$schema", "frecencyDbPath", "historyDbPath"] as const;
const BOOLEAN_KEYS = ["enableFsRootScanning", "enableHomeDirScanning", "warnOnHomeDirScan", "followSymlinks"] as const;
const CONFIG_KEYS = new Set<string>(["mode", ...STRING_KEYS, ...BOOLEAN_KEYS]);

export function loadConfig(agentDir = piDataDir()): FffConfig {
	const configPath = join(agentDir, CONFIG_FILE_NAME);
	const invalid = (reason: string) => new Error(`Invalid pi-fff config at ${configPath}: ${reason}`);
	const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));

	let contents: string;
	try {
		contents = readFileSync(configPath, "utf8");
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Could not read pi-fff config at ${configPath}: ${errMsg(error)}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(contents);
	} catch (error: unknown) {
		throw invalid(`not valid JSON (${errMsg(error)})`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw invalid("expected a JSON object");
	}
	const record = parsed as Record<string, unknown>;

	for (const key of Object.keys(record)) {
		if (!CONFIG_KEYS.has(key)) throw invalid(`unknown option "${key}"`);
	}
	if (record.mode !== undefined && !VALID_MODES.includes(record.mode as FffMode)) {
		throw invalid(`"mode" must be one of ${VALID_MODES.join(", ")}`);
	}
	for (const key of STRING_KEYS) {
		const value = record[key];
		if (value !== undefined && (typeof value !== "string" || value.length === 0)) {
			throw invalid(`"${key}" must be a non-empty string`);
		}
	}
	for (const key of BOOLEAN_KEYS) {
		if (record[key] !== undefined && typeof record[key] !== "boolean") {
			throw invalid(`"${key}" must be a boolean`);
		}
	}

	return record as FffConfig;
}
