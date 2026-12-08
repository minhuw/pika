import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./http-stream.ts";
import { magpieModelName } from "./model-identity.ts";
import { type MagpieCompactionConfig, registerNativeCompaction } from "./native-compaction/lifecycle.ts";

export const COMPACTION_CONFIG_FILE = "magpie-native-compaction.json";

function readConfigFile(path: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`${path} must contain valid JSON.`);
	}
	if (!isRecord(value)) throw new Error(`${path} must contain a JSON object.`);
	return value;
}

export function loadMagpieCompactionConfig(
	cwd: string,
	projectTrusted: boolean,
	catalog: readonly Pick<Model<any>, "provider" | "api" | "id">[] = [],
): MagpieCompactionConfig {
	const responses = catalog.filter((m) => m.provider === "magpie" && m.api === "openai-responses");
	const auto = (m: Pick<Model<any>, "id">) => /^(?:(?:gpt|chatgpt)-.+|o\d+(?:[-.].+)?)$/.test(magpieModelName(m.id) ?? "");
	const config: MagpieCompactionConfig = {
		enabled: true,
		models: [...new Set(responses.filter(auto).map((m) => m.id))],
		fallbackToBuiltin: true,
	};
	let explicit = false;
	const paths = [join(getAgentDir(), COMPACTION_CONFIG_FILE), ...(projectTrusted ? [join(cwd, ".pi", COMPACTION_CONFIG_FILE)] : [])];
	for (const path of paths) {
		const value = readConfigFile(path);
		if (!value) continue;
		if (Object.keys(value).some((k) => !["enabled", "models", "fallbackToBuiltin"].includes(k)))
			throw new Error(`${path} has an unsupported configuration field.`);
		for (const k of ["enabled", "fallbackToBuiltin"] as const) {
			if (value[k] === undefined) continue;
			if (typeof value[k] !== "boolean") throw new Error(`${path}: ${k} must be a boolean.`);
			config[k] = value[k];
		}
		if (value.models !== undefined) {
			if (!Array.isArray(value.models) || value.models.some((id) => typeof id !== "string" || magpieModelName(id) === undefined))
				throw new Error(`${path}: models must contain exact bare or qualified model IDs, not wildcard patterns.`);
			config.models = [...new Set(value.models as string[])];
			explicit = true;
		}
	}
	if (explicit) {
		const names = new Set(config.models.map(magpieModelName));
		config.models = [...new Set([...config.models, ...responses.filter((m) => names.has(magpieModelName(m.id))).map((m) => m.id)])];
	}
	return config;
}

export function registerMagpieCompaction(pi: ExtensionAPI): void {
	registerNativeCompaction(pi, (ctx) => loadMagpieCompactionConfig(ctx.cwd, ctx.isProjectTrusted(), ctx.modelRegistry.getAll()));
}
