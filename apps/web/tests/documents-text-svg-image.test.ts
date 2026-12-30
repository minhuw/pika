import { textModule } from "@pika/docs-text";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it, vi } from "vitest";
import { ASSET_SCHEME, showImage } from "../src/documents/modes/text/render";

const enc = (text: string) => new TextEncoder().encode(text);

async function setupSession() {
	vi.stubGlobal("URL", {
		...URL,
		createObjectURL: () => "blob:mock-asset",
		revokeObjectURL: () => {},
	});
	const { client } = createMemoryDocuments({ modules: [textModule], seed: [{ id: "t1", type: "text", title: "Doc" }] });
	const session = client.open("t1");
	await new Promise<void>((resolve) => {
		const stop = session.connection.subscribe(() => {
			if (session.connection.get().state === "live") {
				stop();
				resolve();
			}
		});
		if (session.connection.get().state === "live") {
			stop();
			resolve();
		}
	});
	return session;
}

describe("viewBox-only SVG images in text documents", () => {
	it("sizes a viewBox-only SVG asset using its viewBox proportions so it does not collapse", async () => {
		const session = await setupSession();
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="#2563eb"/></svg>';
		const { id } = await session.assets.upload(enc(svg), "image/svg+xml");

		const img = document.createElement("img");
		const err = await showImage(img, session, `${ASSET_SCHEME}${id}`);
		expect(err).toBeUndefined();
		expect(img.style.width).toBe("400px");
		expect(img.style.aspectRatio).toBe("400 / 200");
		session.close();
	});

	it("handles percentage dimensions, XML prolog, non-zero origins, commas, and height-only SVGs, while leaving explicit width+height SVGs and rasters untouched", async () => {
		const session = await setupSession();

		const pctSvg =
			'<?xml version="1.0"?><!-- banner --><svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="-10, -20, 360, 120"><rect width="360" height="120"/></svg>';
		const { id: pctId } = await session.assets.upload(enc(pctSvg), "image/svg+xml");

		const heightOnlySvg =
			'<svg xmlns="http://www.w3.org/2000/svg" height="100" viewBox="0 0 400 200"><rect width="400" height="200"/></svg>';
		const { id: hId } = await session.assets.upload(enc(heightOnlySvg), "image/svg+xml");

		const sizedSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80" viewBox="0 0 400 200"><rect width="400" height="200"/></svg>';
		const { id: sizedId } = await session.assets.upload(enc(sizedSvg), "image/svg+xml");

		const { id: pngId } = await session.assets.upload(new Uint8Array([137, 80, 78, 71]), "image/png");

		const img = document.createElement("img");

		await showImage(img, session, `${ASSET_SCHEME}${pctId}`);
		expect(img.style.width).toBe("360px");
		expect(img.style.aspectRatio).toBe("360 / 120");

		await showImage(img, session, `${ASSET_SCHEME}${hId}`);
		expect(img.style.width).toBe("200px");
		expect(img.style.aspectRatio).toBe("400 / 200");

		await showImage(img, session, `${ASSET_SCHEME}${sizedId}`);
		expect(img.style.width).toBe("");
		expect(img.style.aspectRatio).toBe("");

		await showImage(img, session, `${ASSET_SCHEME}${pctId}`);
		expect(img.style.width).toBe("360px");
		await showImage(img, session, `${ASSET_SCHEME}${pngId}`);
		expect(img.style.width).toBe("");
		expect(img.style.aspectRatio).toBe("");

		session.close();
	});
});
