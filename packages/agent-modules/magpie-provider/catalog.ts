import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentHostContext } from "../host-context.ts";
import type { MagpieApi } from "./streams.ts";

export type MagpieCatalog = { models: Model<MagpieApi>[]; generation: number };
export type MagpieCatalogs = (origin: string, apiKey: string | undefined, provenance: string | undefined) => MagpieCatalog;
export const emptyMagpieCatalog = (): MagpieCatalog => ({ models: [], generation: 0 });

const CATALOGS_STATE_KEY = "magpie.catalogs";
const defaultCatalogs = new Map<string, WeakRef<MagpieCatalog>>();

export function sharedMagpieCatalogs(agentDir: string, host?: AgentHostContext): MagpieCatalogs {
	const catalogs = host
		? host.getOrCreateState(CATALOGS_STATE_KEY, () => new Map<string, WeakRef<MagpieCatalog>>())
		: defaultCatalogs;
	const scope = resolve(agentDir);
	return (origin, apiKey, provenance) => {
		const id = createHash("sha256")
			.update(JSON.stringify([scope, origin, apiKey, provenance]))
			.digest("hex");
		let catalog = catalogs.get(id)?.deref();
		if (!catalog) {
			for (const [k, ref] of catalogs) if (!ref.deref()) catalogs.delete(k);
			catalogs.set(id, new WeakRef((catalog = emptyMagpieCatalog())));
		}
		return catalog;
	};
}
