/**
 * pdf.js with everything it may load from this site: its two workers, character maps, fonts for PDFs that lack theirs,
 * and image decoders. Import this file only with `import()`. The legacy build is the one that runs in browsers older than
 * a few months.
 */
import { GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import rendererUrl from "pdfjs-dist/legacy/build/pdf.renderer.min.mjs?worker&url";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker&url";

// The page's policy allows no `data:` requests, so nothing is inlined.
const urls: Record<string, string> = {
	...import.meta.glob<string>("/node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?url&no-inline", import: "default", eager: true }),
	...import.meta.glob<string>("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", {
		query: "?url&no-inline",
		import: "default",
		eager: true,
	}),
	...import.meta.glob<string>("/node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm", {
		query: "?url&no-inline",
		import: "default",
		eager: true,
	}),
	// Not asked for, but served beside what they are about, as they demand.
	...import.meta.glob<string>(["/node_modules/pdfjs-dist/LICENSE", "/node_modules/pdfjs-dist/{standard_fonts,wasm}/LICENSE_*"], {
		query: "?url&no-inline",
		import: "default",
		eager: true,
	}),
};
const byName = new Map(Object.entries(urls).map(([path, url]) => [path.slice(path.lastIndexOf("/") + 1), url]));

GlobalWorkerOptions.workerSrc = workerUrl;
GlobalWorkerOptions.rendererSrc = rendererUrl;

/** pdf.js asks for these by name, and only here. */
export class BundledFiles {
	async fetch({ filename }: { kind: string; filename: string }): Promise<Uint8Array> {
		const url = byName.get(filename);
		if (!url) throw new Error(`pdf.js asked for ${filename}, which is not bundled`);
		const response = await fetch(url);
		if (!response.ok) throw new Error(`Could not load ${filename} (${response.status})`);
		return new Uint8Array(await response.arrayBuffer());
	}
}

export * from "pdfjs-dist/legacy/build/pdf.mjs";
