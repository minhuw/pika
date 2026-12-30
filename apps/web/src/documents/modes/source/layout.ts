/**
 * How a document is laid out, remembered on this device for each document. The versions in its history have the same id
 * and so the same layout.
 */
import { isPhoneViewport } from "../../../lib/phone";
import { readLocal, writeLocal } from "../../../lib/storage";
import type { SplitView } from "./Split";

export type Device = "desktop" | "tablet" | "phone";
export interface Layout {
	view: SplitView;
	/** The width of a web page. */
	device: Device;
}

const KEY = "pika-document-layouts";
/** The documents laid out last; older ones open as new ones do. */
const MAX_DOCUMENTS = 200;
const VALUES: { [K in keyof Layout]: readonly Layout[K][] } = {
	view: ["split", "source", "preview"],
	device: ["desktop", "tablet", "phone"],
};

/** What this page has set, for a browser that stores nothing. */
const known = new Map<string, Partial<Layout>>();

function readable(value: unknown): Partial<Layout> {
	if (typeof value !== "object" || value === null) return {};
	const { view, device } = value as Record<string, unknown>;
	const [v, d] = [VALUES.view.find((item) => item === view), VALUES.device.find((item) => item === device)];
	return { ...(v && { view: v }), ...(d && { device: d }) };
}

/** Pairs of a document and its layout, the one changed last at the end. */
function stored(): [string, unknown][] {
	try {
		const value: unknown = JSON.parse(readLocal(KEY) ?? "[]");
		return Array.isArray(value)
			? value.filter((item): item is [string, unknown] => Array.isArray(item) && typeof item[0] === "string")
			: [];
	} catch {
		// Not written by this version of pika, so there is nothing to go by.
		return [];
	}
}

export const readLayout = (documentId: string): Partial<Layout> => {
	const desktop = known.get(documentId) ?? readable(stored().find(([id]) => id === documentId)?.[1]);
	if (isPhoneViewport()) return { ...desktop, view: "preview" };
	return desktop;
};

/** Remembers the parts of `change` that belong to the layout. Phone choices never overwrite desktop layout. */
export function rememberLayout(documentId: string, change: object): void {
	if (isPhoneViewport()) return;
	const next = readable(change);
	if (Object.keys(next).length === 0) return;
	const layout = { ...readLayout(documentId), ...next };
	known.set(documentId, layout);
	writeLocal(KEY, JSON.stringify([...stored().filter(([id]) => id !== documentId), [documentId, layout]].slice(-MAX_DOCUMENTS)));
}
