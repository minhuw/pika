import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { MagpieApi } from "./streams.ts";

export type MagpieCatalog = { models: Model<MagpieApi>[]; generation: number };
export type MagpieCatalogs = (origin: string, apiKey: string | undefined, provenance: string | undefined) => MagpieCatalog;
export const emptyMagpieCatalog = (): MagpieCatalog => ({ models: [], generation: 0 });

// Pi loads extensions with separate module caches; share only weak-referenced catalog data.
const key = Symbol.for("pi-extensions.magpie.catalogs.v1");
export function sharedMagpieCatalogs(agentDir: string): MagpieCatalogs {
	const global = globalThis as typeof globalThis & { [key]?: Map<string, WeakRef<MagpieCatalog>> };
	const catalogs = (global[key] ??= new Map());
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
