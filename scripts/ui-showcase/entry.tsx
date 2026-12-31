/**
 * Dev-only entry for the Real-App 11-View Pika Lookbook harness.
 *
 * Mounts the exact production `@pika/web` `<App />` (same router, providers, and screens) without the
 * dev-only Agentation overlay, after seeding the browser's node key-store pins from the harness server
 * and (when present) the in-memory documents backend. Not part of any production build.
 */
import { createRoot } from "react-dom/client";
import { App } from "../../apps/web/src/App";
import { IndexedDbKeyStore } from "../../apps/web/src/nodes/identity";
import { indexedDbName, readStorageBase } from "../../apps/web/src/lib/storage";
import type { DocumentsClient } from "../../packages/documents/src/index.ts";
import { seedShowcaseDocuments } from "./documents";
import "../../apps/web/src/styles.css";

declare global {
	interface Window {
		__PIKA_SHOWCASE_DOCUMENTS_CLIENT__?: DocumentsClient;
	}
}

interface PinSeed {
	node: string;
	fingerprint: string;
	publicKey: string;
	name: string;
	pinnedAt: number;
}

async function seedPins(): Promise<void> {
	try {
		const response = await fetch("/__showcase/pins");
		if (!response.ok) return;
		const pins = (await response.json()) as PinSeed[];
		const store = new IndexedDbKeyStore(indexedDbName(readStorageBase()));
		for (const pin of pins) await store.pin(pin);
	} catch (error) {
		console.error("[ui-showcase] failed to seed node pins", error);
	}
}

async function boot(): Promise<void> {
	const params = new URLSearchParams(window.location.search);
	const requested = params.get("theme");
	const stored = localStorage.getItem("pika-theme");
	const theme = requested === "dark" || requested === "light" ? requested : stored === "dark" || stored === "light" ? stored : null;
	if (theme) {
		document.documentElement.dataset.theme = theme;
		try {
			localStorage.setItem("pika-theme", theme);
		} catch {
			// ignore
		}
	}
	await seedPins();
	try {
		const { memory } = await seedShowcaseDocuments();
		window.__PIKA_SHOWCASE_DOCUMENTS_CLIENT__ = memory.client;
	} catch (error) {
		console.error("[ui-showcase] failed to seed showcase documents", error);
	}
	createRoot(document.getElementById("root")!).render(<App base="/" />);
}

void boot();
