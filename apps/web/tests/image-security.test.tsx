import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { setApiBaseMeta } from "../src/lib/desktop";
import {
	classifyImageContent,
	classifyImageSrc,
	normalizeImageMimeType,
	SAFE_IMAGE_MIME_TYPES,
	safeDataImageSrc,
} from "../src/lib/safe-image";
import type { ImageContent, ToolResultMessage } from "../src/lib/types";
import { TimelineItemView } from "../src/session/TimelineItemView";
import { ResultImages } from "../src/session/tools/shared";
import { entry, toolResultMessage, userMessage } from "./support/fixtures";
import { renderInSession } from "./support/render";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SVG_B64 = "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjxzY3JpcHQ+YWxlcnQoMSk8L3NjcmlwdD48L3N2Zz4=";
const HTML_B64 = "PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==";
const imgBlock = (mimeType: string, data: string, src?: string): ImageContent => ({
	type: "image",
	mimeType,
	data,
	...(src ? { src } : {}),
});
const attrs = (el: Element, names: string[]) => names.map((n) => el.getAttribute(n));
const imgsOf = (root: Element) => [...root.querySelectorAll("img")];
const blockedOf = (root: Element) => [...root.querySelectorAll("[data-blocked-image]")];
const externalOf = (root: Element) => [...root.querySelectorAll<HTMLAnchorElement>("a[data-blocked-external-image]")];

const expectRenderedImgs = (root: Element, srcs: string[]) =>
	expect(imgsOf(root).map((el) => attrs(el, ["src", "referrerpolicy"]))).toEqual(srcs.map((s) => [s, "no-referrer"]));
function expectBlockedAndExternal(root: Element, count: number, mimes: [number, string][], href: string) {
	const blocked = blockedOf(root);
	expect([imgsOf(root).length, blocked.length]).toEqual([0, count]);
	for (const [i, mime] of mimes) expect(blocked[i].textContent).toContain(mime);
	expect(externalOf(root).map((a) => attrs(a, ["href", "rel"]))).toEqual([[href, "noopener noreferrer"]]);
}

describe("safe-image helpers", () => {
	it("normalizes allowlisted raster MIME types and rejects SVG and non-images", () => {
		for (const m of [
			"image/png",
			"image/jpeg",
			"image/gif",
			"image/webp",
			"image/avif",
			"image/bmp",
			"image/x-icon",
			"image/vnd.microsoft.icon",
		]) {
			expect([SAFE_IMAGE_MIME_TYPES.has(m), normalizeImageMimeType(m)]).toEqual([true, m]);
		}
		expect([
			normalizeImageMimeType(" IMAGE/PNG ; charset=utf-8 "),
			...["image/svg+xml", "image/svg+xml;charset=utf-8", "text/html", "application/javascript", "", undefined].map(normalizeImageMimeType),
		]).toEqual(["image/png", null, null, null, null, null, null]);
	});
	it("builds safe data URLs only for allowlisted raster MIME types with non-empty data", () => {
		expect([
			safeDataImageSrc("image/png", PNG_B64),
			safeDataImageSrc("IMAGE/WEBP; charset=binary", PNG_B64),
			...(
				[
					["image/svg+xml", SVG_B64],
					["text/html", HTML_B64],
					["image/png", ""],
					["image/png", "   "],
					[undefined, PNG_B64],
				] as const
			).map(([m, d]) => safeDataImageSrc(m, d)),
		]).toEqual([`data:image/png;base64,${PNG_B64}`, `data:image/webp;base64,${PNG_B64}`, null, null, null, null, null]);
	});
	it("classifies same-origin, external, data, and unsafe image URLs", () => {
		const origin = "https://pika.example";
		for (const src of [
			"/api/v1/sessions/s1/images/0",
			"./shot.png",
			"../shot.png",
			"images/shot.png?v=1:2",
			"https://pika.example/api/v1/sessions/s1/images/0",
			"//pika.example/api/v1/sessions/s1/images/0",
			`data:image/png;base64,${PNG_B64}`,
		]) {
			expect(classifyImageSrc(src, origin)).toEqual({ kind: "allowed", src });
		}
		for (const [url, href] of [
			["https://tracker.example/pixel.png", "https://tracker.example/pixel.png"],
			["http://pika.example/api/img.png", "http://pika.example/api/img.png"],
			["https://pika.example:8443/api/img.png", "https://pika.example:8443/api/img.png"],
			["//tracker.example/p.png", "https://tracker.example/p.png"],
		])
			expect(classifyImageSrc(url, origin)).toEqual({ kind: "external", href });
		for (const bad of [
			"",
			"   ",
			`data:image/svg+xml;base64,${SVG_B64}`,
			"data:image/svg+xml,<svg/>",
			`data:text/html;base64,${HTML_B64}`,
			"data:image/png,",
			"data:image/png",
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"vbscript:msgbox(1)",
			"file:///etc/passwd",
			"blob:https://pika.example/uuid",
			"java\tscript:alert(1)",
			"https://pika.example/\nfoo",
			"/\\tracker.example/p.png",
			"\\\\tracker.example/p.png",
			"http:relative.png",
		])
			expect(classifyImageSrc(bad, origin).kind, `expected blocked for ${JSON.stringify(bad)}`).toBe("blocked");
	});
	it("classifies inline image content blocks consistently", () => {
		expect([
			classifyImageContent({ mimeType: "image/png", data: PNG_B64 }),
			classifyImageContent({ mimeType: "image/svg+xml", data: SVG_B64 }).kind,
			classifyImageContent({ mimeType: "image/svg+xml", data: "", src: "/api/v1/sessions/s1/entries/1/image/0" }).kind,
			classifyImageContent({ mimeType: "image/png", data: "", src: "https://tracker.example/pixel.png" }, "https://pika.example"),
		]).toEqual([
			{ kind: "allowed", src: `data:image/png;base64,${PNG_B64}` },
			"blocked",
			"blocked",
			{ kind: "external", href: "https://tracker.example/pixel.png" },
		]);
	});
	it("allows paired origin URLs and resolves relative /api/... paths against pika-api-base under app://pika", () => {
		const orig = window.location;
		Object.defineProperty(window, "location", {
			configurable: true,
			value: { ...orig, protocol: "app:", origin: "app://pika", href: "app://pika/workspace" },
		});
		const paired = "https://hub.example.com/u/alice/api/v1/img.png";
		try {
			setApiBaseMeta("", "/");
			expect(classifyImageSrc(paired)).toEqual({ kind: "external", href: paired });
			setApiBaseMeta("https://hub.example.com", "/u/alice");
			expect([
				classifyImageSrc(paired),
				classifyImageSrc("/api/v1/sessions/s1/images/0"),
				classifyImageSrc("/u/alice/api/v1/sessions/s1/images/0"),
				classifyImageSrc("https://evil.example/pixel.png"),
				classifyImageSrc("/\\evil.example/x.png").kind,
			]).toEqual([
				{ kind: "allowed", src: paired },
				{ kind: "allowed", src: "https://hub.example.com/api/v1/sessions/s1/images/0" },
				{ kind: "allowed", src: "https://hub.example.com/u/alice/api/v1/sessions/s1/images/0" },
				{ kind: "external", href: "https://evil.example/pixel.png" },
				"blocked",
			]);
			setApiBaseMeta("", "/");
			expect(classifyImageSrc(paired)).toEqual({ kind: "external", href: paired });
		} finally {
			setApiBaseMeta("", "/");
			Object.defineProperty(window, "location", { configurable: true, value: orig });
		}
	});
});

describe("Markdown image hardening", () => {
	it.each([
		[
			"relative",
			() => '![Screenshot](/api/v1/sessions/s1/images/0 "Build result")',
			() => ["/api/v1/sessions/s1/images/0", "Screenshot", "Build result", "no-referrer", "lazy"],
		],
		[
			"absolute",
			() => `![Same origin](${window.location.origin}/api/v1/sessions/s1/images/0)`,
			() => [`${window.location.origin}/api/v1/sessions/s1/images/0`, "Same origin", null, "no-referrer", "lazy"],
		],
	])("renders same-origin %s images with referrerPolicy=no-referrer", (_kind, md, expected) => {
		const img = render(<Markdown text={md()} />).container.querySelector("img")!;
		expect(img).not.toBeNull();
		expect(attrs(img, ["src", "alt", "title", "referrerpolicy", "loading"])).toEqual(expected());
	});
	it("blocks external http(s) and protocol-relative images and renders a safe fallback link", () => {
		const { container } = render(
			<Markdown text={"![Tracking pixel](https://tracker.example/pixel.png)\n\n![](//tracker.example/p.png)"} />,
		);
		const links = externalOf(container);
		expect([
			imgsOf(container).length,
			links.length,
			attrs(links[0], ["href", "target", "rel"]),
			links[0].textContent,
			links[1].getAttribute("href"),
			attrs(links[1], ["target", "rel"]),
			links[1].textContent,
		]).toEqual([
			0,
			2,
			["https://tracker.example/pixel.png", "_blank", "noopener noreferrer"],
			expect.stringContaining("Tracking pixel"),
			expect.stringMatching(/^https?:\/\/tracker\.example\/p\.png$/),
			["_blank", "noopener noreferrer"],
			expect.stringContaining("tracker.example/p.png"),
		]);
	});
	it("allows raster data:image/png URLs and blocks data:image/svg+xml, data:text/html, javascript:, and file: URLs", () => {
		const { container } = render(
			<Markdown
				text={[
					`![PNG](data:image/png;base64,${PNG_B64})`,
					`![SVG](data:image/svg+xml;base64,${SVG_B64})`,
					`![HTML](data:text/html;base64,${HTML_B64})`,
					"![XSS](javascript:alert(1))",
					"![Local](file:///etc/passwd)",
				].join("\n\n")}
			/>,
		);
		const imgs = imgsOf(container);
		expect([
			imgs.length,
			container.querySelectorAll("a").length,
			attrs(imgs[0], ["src", "alt", "referrerpolicy"]),
			blockedOf(container).map((el) => el.textContent),
		]).toEqual([
			1,
			0,
			[`data:image/png;base64,${PNG_B64}`, "PNG", "no-referrer"],
			["[Blocked image: SVG]", "[Blocked image: HTML]", "[Blocked image: XSS]", "[Blocked image: Local]"],
		]);
	});
});

describe("TimelineItemView inline image hardening", () => {
	const renderUser = (images: ImageContent[]) =>
		renderInSession(
			<TimelineItemView
				item={{
					kind: "user",
					key: "1",
					seq: 1,
					entry: entry(1, userMessage("attached")),
					content: [{ type: "text", text: "attached" }, ...images],
				}}
			/>,
		);
	it("renders allowlisted raster base64 and same-origin src images with referrerPolicy=no-referrer", () => {
		expectRenderedImgs(
			renderUser([imgBlock("image/png", PNG_B64), imgBlock("image/webp", "", "/api/v1/sessions/s1/entries/1/image/1")]).container,
			[`data:image/png;base64,${PNG_B64}`, "/api/v1/sessions/s1/entries/1/image/1"],
		);
	});
	it("blocks image/svg+xml, text/html, and untrusted external src images", () => {
		expectBlockedAndExternal(
			renderUser([
				imgBlock("image/svg+xml", SVG_B64),
				imgBlock("text/html", HTML_B64),
				imgBlock("image/svg+xml", "", "/api/v1/sessions/s1/entries/1/image/2"),
				imgBlock("image/png", "", "https://tracker.example/pixel.png"),
			]).container,
			3,
			[
				[0, "image/svg+xml"],
				[1, "text/html"],
				[2, "image/svg+xml"],
			],
			"https://tracker.example/pixel.png",
		);
	});
});

describe("tools/shared ResultImages hardening", () => {
	const renderResults = (images: ImageContent[]) =>
		render(<ResultImages result={toolResultMessage("call_img", "read", "ok", { images }).message as ToolResultMessage} />);
	it("renders allowlisted raster base64 and same-origin src images with referrerPolicy=no-referrer", () => {
		expectRenderedImgs(
			renderResults([
				imgBlock("image/jpeg", PNG_B64),
				imgBlock("image/avif", PNG_B64),
				imgBlock("image/png", "", "/api/v1/sessions/s1/entries/2/image/2"),
			]).container,
			[`data:image/jpeg;base64,${PNG_B64}`, `data:image/avif;base64,${PNG_B64}`, "/api/v1/sessions/s1/entries/2/image/2"],
		);
	});
	it("blocks image/svg+xml, text/html, javascript: src, backslash smuggling, and external src images", () => {
		expectBlockedAndExternal(
			renderResults([
				imgBlock("image/svg+xml", SVG_B64),
				imgBlock("text/html", HTML_B64),
				imgBlock("image/png", "", "javascript:alert(1)"),
				imgBlock("image/png", "", "/\\tracker.example/tool.png"),
				imgBlock("image/png", "", "https://tracker.example/tool.png"),
			]).container,
			4,
			[
				[0, "image/svg+xml"],
				[1, "text/html"],
			],
			"https://tracker.example/tool.png",
		);
	});
});
