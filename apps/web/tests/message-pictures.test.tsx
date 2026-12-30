/** Pictures of a message are made small enough before they are sent, and the draft keeps the originals. */
import { createMemoryDevice, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downscaleCloudImage } from "../src/cloud/imageDownscaler";
import { lookAtImage } from "../src/lib/imageBytes";
import { type DecodedImage, imageSteps, readAsDataUrl, type ShrinkDeps, shrinkImage, splitDataUrl } from "../src/lib/shrinkImage";
import { type AgentImage, type ClientMessage, LIMITS, maxInnerJsonForFrame, utf8Length } from "../src/nodes/contract";
import { type DraftPlace, MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { ComposerDock, type ComposerSent, type ComposerSubmitPayload } from "../src/nodes/workspace/ComposerDock";
import {
	ENVELOPE_BYTES,
	MessagePictures,
	PICTURE_JSON_BYTES,
	type PicturePlan,
	roomForPictures,
} from "../src/nodes/workspace/messagePictures";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { nodeCrypto } from "./support/fakeNode";
import { makeAgent, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

const KiB = 1024;
const MAX = LIMITS.maxAgentCommandBytes;

/** A picture of the test. Its bytes say its size in px and how well it can be packed; `length` is that of its base64. */
function picture(
	name: string,
	{ width = 3024, height = 1964, density = 0.2, length = 4_000_000, mimeType = "image/png" } = {},
): AgentImage {
	const head = btoa(`${width},${height},${density},${name}`.padEnd(48, " "));
	return { type: "image", data: head.padEnd(length, "A"), mimeType };
}
interface Made {
	name: string;
	width: number;
	height: number;
	mimeType: string;
	quality: number;
}
const madeOf = ({ data }: { data: string }): Made => JSON.parse(atob(data.slice(0, 160))) as Made;

function fakeBrowser({ webp = true, gate }: { webp?: boolean; gate?: Promise<void> } = {}) {
	const rendered: Made[] = [];
	const deps: Required<ShrinkDeps> = {
		decode: async (blob) => {
			await gate;
			const [width, height, density, name] = atob(splitDataUrl(await readAsDataUrl(blob)).data.slice(0, 64)).split(",") as [
				string,
				string,
				string,
				string,
			];
			if (!Number(width)) throw new Error("not a picture");
			return {
				width: Number(width),
				height: Number(height),
				source: { density: Number(density), name: name.trim() } as unknown as CanvasImageSource,
				cleanup: () => {},
			};
		},
		render: async (source, width, height, wanted, quality) => {
			const { density, name } = source as unknown as { density: number; name: string };
			const mimeType = wanted === "image/webp" && !webp ? "image/png" : wanted;
			rendered.push({ name, width, height, mimeType: wanted, quality });
			const length = Math.ceil((width * height * density * quality * (mimeType === "image/png" ? 9 : 1)) / 4) * 4;
			return `data:${mimeType};base64,${btoa(JSON.stringify({ name, width, height, mimeType, quality }).padEnd(120, " ")).padEnd(length, "A")}`;
		},
	};
	return { deps, rendered };
}

async function settle(
	own: AgentImage[],
	room: number,
	{ chips = [] as AgentImage[], deps = fakeBrowser().deps, empty = room, store = new MessagePictures(deps) } = {},
): Promise<PicturePlan> {
	for (;;) {
		const plan = store.plan(own, chips, room, empty, "light");
		if (plan.ready) return plan;
		await new Promise<void>((resolve) => {
			const stop = store.subscribe(() => (stop(), resolve()));
			store.prepare(plan.asks);
		});
	}
}

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("The steps of the encoder", () => {
	it("go from good quality at full size over smaller sizes to lower quality at 1568, and only then below", () => {
		const steps = imageSteps(3024, 1964, { smallest: 1024 }).map(({ width, quality }) => [width, quality]);
		expect(steps.slice(0, 6)).toEqual([3024, 2560, 2240, 2048, 1792, 1568].map((edge) => [edge, 0.85]));
		expect(steps.slice(6, 9)).toEqual([0.7, 0.55, 0.4].map((quality) => [1568, quality]));
		expect(steps.slice(9).map(([edge]) => edge)).toEqual([1280, 1152, 1024, 1024]);
	});
	it("never enlarge, and keep a small picture at its size", () => {
		expect(imageSteps(900, 600, { smallest: 1024 }).map(({ width, height }) => [width, height])).toEqual(Array(4).fill([900, 600]));
	});
	it("end at 384 for the cloud", () => {
		expect(imageSteps(3024, 1964, { largest: 2048, smallest: 384 }).map(({ width }) => width)).toEqual([
			2048, 1792, 1568, 1568, 1568, 1568, 1280, 1152, 1024, 1024, 768, 512, 384,
		]);
	});
	it("take JPEG where the browser cannot write WebP, and ask for WebP once", async () => {
		const { deps, rendered } = fakeBrowser({ webp: false });
		const { data } = picture("a");
		const made = await shrinkImage(
			await (async () => new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]))(),
			{ limit: 200 * KiB, smallest: 1024 },
			deps,
		);
		expect([made?.mimeType, made!.data.length <= 200 * KiB]).toEqual(["image/jpeg", true]);
		expect(rendered.filter(({ mimeType }) => mimeType === "image/webp")).toHaveLength(1);
	});
	it("refuse nothing in the cloud that 384 px can carry", async () => {
		const { deps } = fakeBrowser();
		const file = new File([Uint8Array.from(atob(picture("a", { density: 9 }).data), (c) => c.charCodeAt(0))], "a.png", {
			type: "image/png",
		});
		expect((await downscaleCloudImage(file, deps)).width).toBeLessThan(1024);
	});
});

describe("The room of a message", () => {
	it("lets a picture that fits through byte for byte", async () => {
		const { deps, rendered } = fakeBrowser();
		const own = ["image/png", "image/jpeg", "image/webp"].map((mimeType) => picture(mimeType, { length: 200 * KiB, mimeType }));
		expect((await settle(own, 700 * KiB, { deps })).images).toEqual(own);
		expect(rendered).toEqual([]);
	});
	it("encodes other types also when they would fit", async () => {
		const [image] = (await settle([picture("a", { length: 2_000, mimeType: "image/bmp", width: 40, height: 30 })], 700 * KiB)).images;
		expect([image!.mimeType, madeOf(image!).width]).toEqual(["image/webp", 40]);
	});
	it("gives one picture at most 512 KiB", async () => {
		const [image] = (await settle([picture("a")], 5_000_000)).images;
		expect(image!.data.length).toBeLessThanOrEqual(MAX);
		expect(image!.data.length).toBeGreaterThan(MAX / 2);
	});
	it("leaves a small picture as it is and divides the rest between two large ones", async () => {
		const small = picture("small", { length: 40 * KiB });
		const { images, bytes, problems } = await settle([picture("a"), small, picture("b")], 700 * KiB);
		expect(images[1]).toEqual(small);
		const [a, b] = [images[0]!.data.length, images[2]!.data.length];
		expect(Math.min(a, b) / Math.max(a, b)).toBeGreaterThan(0.7);
		expect([bytes <= 700 * KiB, bytes > 350 * KiB, problems.size]).toEqual([true, true, 0]);
	});
	it("says it of the picture that was added last, and not of one below 1024 px", async () => {
		const own = ["a", "b", "c"].map((name) => picture(name, { density: 1.2 }));
		const plan = await settle(own, 700 * KiB);
		expect([...plan.problems]).toEqual([[own[2]!.data, "room"]]);
		for (const image of plan.images) expect(madeOf(image).width).toBeGreaterThanOrEqual(1024);
	});
	it("says it of the picture that fits in no message, whenever it was added", async () => {
		const own = [picture("huge", { density: 9 }), picture("b")];
		expect([...(await settle(own, 700 * KiB)).problems]).toEqual([[own[0]!.data, "room"]]);
	});
	it("blames the text when that leaves no room", async () => {
		const plan = await settle([picture("a")], 2_000, { empty: 700 * KiB });
		expect([plan.textTooLong, plan.problems.size]).toEqual([true, 0]);
		expect(roomForPictures("a".repeat(MAX + 1), 2 * 1024 * KiB)).toBeLessThan(0);
	});
	it("divides again without a second encoding of the same step", async () => {
		const { deps, rendered } = fakeBrowser();
		const store = new MessagePictures(deps);
		const own = [picture("a"), picture("b")];
		const wide = await settle(own, 700 * KiB, { store });
		const narrow = await settle(own, 200 * KiB, { store });
		expect(narrow.bytes).toBeLessThan(wide.bytes);
		expect(new Set(rendered.map((made) => JSON.stringify(made))).size).toBe(rendered.length);
		const count = rendered.length;
		expect([(await settle(own, 700 * KiB, { store })).images, rendered.length]).toEqual([wide.images, count]);
	});

	it.each([
		["N-1", -1, true],
		["N", 0, true],
		["N+1", 1, false],
	] as const)("at %s of the frame", async (_name, more, asItIs) => {
		const message = '说 "hi"\n\t\\ 🎉'.repeat(3_000);
		const frame = 1024 * KiB;
		const one = picture("one", { length: 200 * KiB });
		const rest = roomForPictures(message, frame) - one.data.length - 2 * PICTURE_JSON_BYTES;
		expect(rest).toBeLessThan(MAX);
		const own = [one, picture("two", { length: rest + more, mimeType: "image/jpeg" })];
		const { images } = await settle(own, roomForPictures(message, frame));
		expect(images[1]!.data === own[1]!.data).toBe(asItIs);
		const size = (request: object) => utf8Length(JSON.stringify(request));
		const command = { type: "agent.command", id: "r123456", agentId: "a".repeat(64), command: { type: "follow_up", message, images } };
		const spawn = {
			type: "agent.spawn",
			id: "r123456",
			agentId: "a".repeat(64),
			profile: { kind: "coding", cwd: `/${"x".repeat(4_095)}` },
			provider: "p".repeat(128),
			model: "m".repeat(256),
			thinking: "medium",
			serviceTier: "standard",
			language: "Simplified Chinese",
			autoAttach: true,
			deferHydration: true,
			initialPrompt: { message, images },
		};
		expect(Math.max(size(command), size(spawn))).toBeLessThanOrEqual(maxInnerJsonForFrame(frame));
		if (more === 0) expect(maxInnerJsonForFrame(frame) - size(command)).toBeLessThanOrEqual(ENVELOPE_BYTES);
	});
});

describe("The first bytes of a picture", () => {
	const STILL_GIF = "R0lGODlhAgACAPAAAP8AAAAAACH5BAAAAAAALAAAAAACAAIAAAIChFEAOw==";
	const GIF =
		"R0lGODlhAgACAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAAAAAACwAAAAAAgACAAACAoRRACH5BAAAAAAALAAAAAACAAIAgAAA/wAAAAIChFEAOw==";
	const APNG =
		"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAIYWNUTAAAAAIAAAABhIqj5gAAABpmY1RMAAAAAAAAAAIAAAACAAAAAAAAAAAAAQABAADkATPhAAAAEElEQVR4nGP8zwACLGCSAQANKwEFFy/MTAAAABpmY1RMAAAAAQAAAAIAAAACAAAAAAAAAAAAAQABAAB/ctk1AAAAFmZkQVQAAAACeJxjZGD4z8DAwMIABgALLQEFLYPCMgAAAABJRU5ErkJggg==";
	const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==";
	const WEBP =
		"UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA=";
	const STILL_WEBP = "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=";
	it.each([
		["GIF", GIF, "image/gif", true],
		["still GIF", STILL_GIF, "image/gif", false],
		["APNG", APNG, "image/png", true],
		["PNG", PNG, "image/png", false],
		["animated WebP", WEBP, "image/webp", true],
		["WebP", STILL_WEBP, "image/webp", false],
		["something else", "AAAA", undefined, false],
		["broken GIF", GIF.slice(0, 40), "image/gif", false],
	])("of a %s", (_name, data, mimeType, moves) => expect(lookAtImage(data)).toEqual({ mimeType, moves, turned: false }));

	it("send the first frame of an animation that would fit, and leave its still sister alone", async () => {
		const decode = async (): Promise<DecodedImage> => ({
			width: 2,
			height: 2,
			source: { density: 1, name: "x" } as unknown as CanvasImageSource,
			cleanup: () => {},
		});
		const deps = { ...fakeBrowser().deps, decode };
		for (const [data, mimeType] of [
			[GIF, "image/gif"],
			[APNG, "image/png"],
			[WEBP, "image/webp"],
		] as const) {
			const plan = await settle([{ type: "image", data, mimeType }], 700 * KiB, { deps });
			expect([[...plan.stills], plan.images[0]!.data === data]).toEqual([[data], false]);
		}
		const still = await settle([{ type: "image", data: PNG, mimeType: "image/png" }], 700 * KiB, { deps });
		expect([still.stills.size, still.images[0]!.data]).toEqual([0, PNG]);
	});
});

describe("A picture that its EXIF turns", () => {
	/** 16 x 8 px, without EXIF. */
	const JPEG =
		"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAWEAEBAQAAAAAAAAAAAAAAAAAAFGH/xAAVAQEBAAAAAAAAAAAAAAAAAAAEBv/EABgRAAMBAQAAAAAAAAAAAAAAAAAEFVFS/9oADAMBAAIRAxEAPwCZq0q0FLLW5FUWNP/Z";
	const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVQI12P8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==";
	const WEBP = "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=";
	const SIGN = "Exif\0\0";
	const number = (value: number, length: number, order: "II" | "MM") => {
		const bytes = Array.from({ length }, (_, i) => String.fromCharCode((value >> (8 * i)) & 255));
		return (order === "II" ? bytes : bytes.reverse()).join("");
	};
	/** The maker's name stands before the orientation, as in a photo of a camera. */
	const tiff = (order: "II" | "MM", orientation: number) => {
		const n = (value: number, length: number) => number(value, length, order);
		const maker = n(0x010f, 2) + n(2, 2) + n(4, 4) + "Cam\0";
		return order + n(42, 2) + n(8, 4) + n(2, 2) + maker + n(0x0112, 2) + n(3, 2) + n(1, 4) + n(orientation, 2) + n(0, 2) + n(0, 4);
	};
	/** Behind the JFIF block, where phones and editors put it. */
	const jpeg = (block: string) => {
		const bytes = atob(JPEG);
		return btoa(bytes.slice(0, 20) + "\xff\xe1" + number(block.length + 2, 2, "MM") + block + bytes.slice(20));
	};
	const XMP = "http://ns.adobe.com/xap/1.0/\0<x/>";
	const png = (block: string) => {
		const bytes = atob(PNG);
		return btoa(`${bytes.slice(0, -12)}${number(block.length, 4, "MM")}eXIf${block}\0\0\0\0${bytes.slice(-12)}`);
	};
	const webp = (block: string) => {
		const body = `${atob(WEBP).slice(8)}EXIF${number(block.length, 4, "II")}${block}`;
		return btoa(`RIFF${number(body.length, 4, "II")}${body}`);
	};

	it.each([
		["JPEG, Motorola order", jpeg(SIGN + tiff("MM", 6)), true],
		["JPEG, Intel order", jpeg(SIGN + tiff("II", 8)), true],
		["mirrored JPEG", jpeg(SIGN + tiff("II", 2)), true],
		["upright JPEG, Motorola order", jpeg(SIGN + tiff("MM", 1)), false],
		["upright JPEG, Intel order", jpeg(SIGN + tiff("II", 1)), false],
		["JPEG without EXIF", JPEG, false],
		["JPEG with XMP only", jpeg(XMP), false],
		["JPEG with a value that does not exist", jpeg(SIGN + tiff("MM", 9)), false],
		["JPEG whose block is cut off", jpeg((SIGN + tiff("MM", 6)).slice(0, 30)), false],
		["JPEG whose block has no byte order", jpeg(`${SIGN}XX${tiff("MM", 6).slice(2)}`), false],
		["JPEG whose block points out of the file", jpeg(`${SIGN}MM\0*\x7f\xff\xff\xff`), false],
		["JPEG that ends in its block", jpeg(SIGN + tiff("MM", 6)).slice(0, 48), false],
		["PNG", png(tiff("MM", 6)), true],
		["upright PNG", png(tiff("MM", 1)), false],
		["WebP, which the browser would not turn", webp(tiff("II", 6)), false],
	])("%s", (_name, data, turned) => expect(lookAtImage(data)).toMatchObject({ moves: false, turned }));

	it("finds the block behind XMP", () => {
		const bytes = atob(jpeg(SIGN + tiff("MM", 6)));
		const xmp = `\xff\xe1${number(XMP.length + 2, 2, "MM")}${XMP}`;
		expect(lookAtImage(btoa(bytes.slice(0, 20) + xmp + bytes.slice(20))).turned).toBe(true);
	});

	// The browser decodes it upright, as the fake one here does.
	const deps = {
		...fakeBrowser().deps,
		decode: async (): Promise<DecodedImage> => ({
			width: 8,
			height: 16,
			source: { density: 1, name: "x" } as unknown as CanvasImageSource,
			cleanup: () => {},
		}),
	};
	const turned = jpeg(SIGN + tiff("MM", 6));
	const upright = jpeg(SIGN + tiff("MM", 1));

	it("is encoded again for an agent although it would fit, without a note, and an upright one is not", async () => {
		const own = [turned, upright].map((data): AgentImage => ({ type: "image", data, mimeType: "image/jpeg" }));
		const { images, stills, problems } = await settle(own, 700 * KiB, { deps });
		expect(madeOf(images[0]!)).toMatchObject({ width: 8, height: 16 });
		expect([images[1], stills.size, problems.size]).toEqual([own[1], 0, 0]);
	});
	it("is encoded again for the cloud too", async () => {
		const file = (data: string) => new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], "a.jpg", { type: "image/jpeg" });
		expect(await downscaleCloudImage(file(turned), deps)).toMatchObject({ downscaled: true, width: 8, height: 16 });
		expect(await downscaleCloudImage(file(upright), deps)).toMatchObject({ downscaled: false, data: upright });
	});
});

const ATLAS: DraftPlace = { node: "n1", conversation: "ag-a" };
const BOREALIS: DraftPlace = { node: "n1", conversation: "ag-b" };
const PROVIDERS: ComponentProps<typeof ComposerDock>["providers"] = [];
const area = () => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
const type = (text: string) => act(async () => void fireEvent.change(area(), { target: { value: text } }));
const enter = () => act(async () => void fireEvent.keyDown(area(), { key: "Enter" }));
const sendable = () => !document.querySelector<HTMLButtonElement>("[data-composer-send]")!.disabled;
const ready = () => waitFor(() => expect(sendable()).toBe(true));
const problems = () => [...document.querySelectorAll("[data-picture-problem]")].map((item) => item.textContent);
const tiles = () => document.querySelectorAll("[data-composer-image-chip]").length;
const chipWith = (id: string, image: AgentImage): SurfaceContextChip => ({
	id,
	kind: "desktop-frame",
	label: id,
	image: { mimeType: image.mimeType, data: `data:${image.mimeType};base64,${image.data}` },
});

describe("The composer with large pictures", () => {
	let drafts: MessageDrafts;
	let device: ReturnType<typeof createMemoryDevice>;
	const composer = (props: Partial<ComponentProps<typeof ComposerDock>>) => (
		<MessageDraftsContext.Provider value={drafts}>
			<ComposerDock draftPlace={ATLAS} providers={PROVIDERS} onSubmit={() => {}} {...props} />
		</MessageDraftsContext.Provider>
	);
	const open = () => {
		device = createMemoryDevice("test");
		drafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
	};
	beforeEach(open);

	it("holds the message back while a picture is prepared, then sends the small one and gives the ORIGINAL back after a failure", async () => {
		let go!: () => void;
		const { deps } = fakeBrowser({ gate: new Promise((resolve) => (go = resolve)) });
		const large = picture("a");
		let fail!: (error: Error) => void;
		const onSubmit = vi.fn((_: ComposerSubmitPayload): ComposerSent => ({ taken: new Promise((_ok, no) => (fail = no)) }));
		drafts.field(ATLAS).write("Look", [large]);
		render(composer({ onSubmit, shrink: deps }));
		await enter();
		expect([onSubmit.mock.calls.length, area().value, sendable()]).toEqual([0, "Look", false]);
		await act(async () => go());
		await ready();
		await enter();
		const sent = onSubmit.mock.calls[0]![0].images;
		expect([sent.length, sent[0]!.mimeType, sent[0]!.data.length <= MAX, tiles()]).toEqual([1, "image/webp", true, 0]);
		await act(async () => fail(new Error("offline")));
		expect([area().value, tiles()]).toEqual(["Look", 1]);
		expect(drafts.field(ATLAS).read().images[0]!.data === large.data).toBe(true);
		const listed = await device.listAll();
		const storedImages = listed.rows.flatMap((row) =>
			isValidEntry(row) && row.kind === "message" ? ((row.data as { images?: AgentImage[] }).images ?? []) : [],
		);
		expect(storedImages.map(({ data }) => data.length)).toEqual([large.data.length]);
	});

	it("waits for a file that is still being read", async () => {
		const onSubmit = vi.fn();
		render(composer({ onSubmit, shrink: fakeBrowser().deps }));
		await type("Look");
		fireEvent.change(document.querySelector("[data-composer-file-input]")!, {
			target: { files: [new File([new Uint8Array(9)], "a.png", { type: "image/png" })] },
		});
		fireEvent.keyDown(area(), { key: "Enter" });
		expect(onSubmit).not.toHaveBeenCalled();
		await ready();
		await enter();
		expect(onSubmit.mock.calls[0]![0].images).toHaveLength(1);
	});

	it("does not bring a late result to another agent", async () => {
		let go!: () => void;
		const { deps } = fakeBrowser({ gate: new Promise((resolve) => (go = resolve)) });
		const onSubmit = vi.fn();
		drafts.field(ATLAS).write("Look", [picture("a")]);
		const view = render(composer({ onSubmit, shrink: deps }));
		view.rerender(composer({ onSubmit, shrink: deps, draftPlace: BOREALIS }));
		await type("Other");
		await act(async () => go());
		await enter();
		expect(onSubmit.mock.calls[0]![0]).toMatchObject({ message: "Other", images: [] });
		view.rerender(composer({ onSubmit, shrink: deps }));
		await ready();
		await enter();
		expect(madeOf(onSubmit.mock.calls[1]![0].images[0]!).name).toBe("a");
	});

	it("makes room for a text that grows, after a pause and at the latest when it is sent", async () => {
		const { deps, rendered } = fakeBrowser();
		const onSubmit = vi.fn();
		drafts.field(ATLAS).write("Look", [picture("a"), picture("b")]);
		render(composer({ onSubmit, shrink: deps }));
		await ready();
		const count = rendered.length;
		const long = "长".repeat(150_000);
		await type(`${long}a`);
		await type(long);
		expect(rendered.length).toBe(count);
		await enter();
		expect(onSubmit).not.toHaveBeenCalled();
		await ready();
		await enter();
		const { message, images } = onSubmit.mock.calls[0]![0] as ComposerSubmitPayload;
		expect(images).toHaveLength(2);
		expect(utf8Length(JSON.stringify({ message, images })) + ENVELOPE_BYTES).toBeLessThanOrEqual(maxInnerJsonForFrame());
	});

	it("says at the tile what does not fit, before what is not kept, and goes on when it is removed", async () => {
		const onSubmit = vi.fn();
		vi.spyOn(drafts, "isUnkept").mockReturnValue(true);
		drafts.field(ATLAS).write(
			"Look",
			["a", "b", "c"].map((name) => picture(name, { density: 1.2 })),
		);
		render(composer({ onSubmit, shrink: fakeBrowser().deps }));
		await waitFor(() => expect(problems()).toEqual(["Does not fit in this message"]));
		expect(document.querySelector("[data-composer-image-chip='2']")!.textContent).toBe(
			"PNGDoes not fit in this messageWill not be kept if you leave",
		);
		await enter();
		expect([onSubmit.mock.calls.length, area().value]).toEqual([0, "Look"]);
		await act(async () => void fireEvent.click(document.querySelector("[data-remove-image='2']")!));
		await ready();
		expect(problems()).toEqual([]);
	});

	it("says it of the text when that leaves no room", async () => {
		drafts.field(ATLAS).write("a".repeat(MAX + 1), [picture("a")]);
		render(composer({ shrink: fakeBrowser().deps }));
		await waitFor(() => expect(document.querySelector("[data-picture-text-too-long]")).not.toBeNull());
		expect([problems(), sendable()]).toEqual([[], false]);
	});

	it("says it at a picture that cannot be read, and at one of which only a frame is sent", async () => {
		const unreadable: AgentImage = { type: "image", data: btoa("nothing".padEnd(48, " ")), mimeType: "image/heic" };
		drafts.field(ATLAS).write("Look", [unreadable]);
		render(composer({ shrink: fakeBrowser().deps }));
		await waitFor(() => expect(problems()).toEqual(["Cannot be read as a picture"]));
		expect(sendable()).toBe(false);
	});

	it("sends the pictures of chips too, small enough", async () => {
		const onSubmit = vi.fn();
		drafts.field(ATLAS).write("Look", [picture("a")]);
		const surfaceChips = [chipWith("Frame", picture("chip"))];
		render(composer({ onSubmit, shrink: fakeBrowser().deps, surfaceChips }));
		await ready();
		await enter();
		const { message, images } = onSubmit.mock.calls[0]![0] as ComposerSubmitPayload;
		expect([images.map((image) => madeOf(image).name), message.includes("<workspace_context>")]).toEqual([["a", "chip"], true]);
		expect(utf8Length(JSON.stringify({ message, images }))).toBeLessThan(maxInnerJsonForFrame());
	});

	it("keeps a picture above 16 and says so, also when kept ones were still loading", async () => {
		const small = (name: string) => picture(name, { length: 400 });
		drafts.field(ATLAS).write(
			"Look",
			Array.from({ length: 16 }, (_, i) => small(`kept ${i}`)),
		);
		await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
		drafts.closeHolders();
		await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
		let go!: () => void;
		const gate = new Promise<void>((resolve) => (go = resolve));
		// Another window on the same device whose IndexedDB openHolder is slow.
		const slowDevice: typeof device = {
			...device,
			openHolder: async (...args) => {
				await gate;
				return device.openHolder(...args);
			},
		};
		drafts = new MessageDrafts(new Outbox(slowDevice, { openThrottleMs: 0, beforeUnload: false }));
		render(composer({ shrink: fakeBrowser().deps, surfaceChips: [] }));
		expect([tiles(), document.querySelector<HTMLButtonElement>("[data-composer-attach]")!.disabled]).toEqual([0, true]);
		const file = new File([Uint8Array.from(atob(small("new").data), (c) => c.charCodeAt(0))], "a.png", { type: "image/png" });
		fireEvent.paste(area(), { clipboardData: { files: [file] } });
		await waitFor(() => expect(tiles()).toBe(1));
		await act(async () => go());
		await waitFor(() => expect(tiles()).toBe(17));
		await waitFor(() => expect(problems()).toEqual(["Only 16 pictures fit in one message"]));
		expect([document.querySelector("[data-composer-image-chip='16'] [data-picture-problem]") !== null, sendable()]).toEqual([true, false]);
	});

	it("says it at the chip when that is above 16", async () => {
		drafts.field(ATLAS).write(
			"Look",
			Array.from({ length: 16 }, (_, i) => picture(`own ${i}`, { length: 400 })),
		);
		const shrink = fakeBrowser().deps;
		const view = render(composer({ shrink }));
		view.rerender(composer({ shrink, surfaceChips: [chipWith("Frame", picture("chip", { length: 400 }))] }));
		await waitFor(() =>
			expect(document.querySelector("[data-surface-chip=Frame] [data-picture-problem]")?.textContent).toBe(
				"Only 16 pictures fit in one message",
			),
		);
	});
});

describe("A large picture on its way to the node, in the app", () => {
	const page = async (theme: "light" | "dark", runState: "idle" | "running", path?: string) => {
		vi.stubGlobal("crypto", nodeCrypto);
		Element.prototype.scrollIntoView = () => {};
		const fills: unknown[] = [];
		vi.stubGlobal("createImageBitmap", async () => ({ width: 3024, height: 1964, close: () => {} }));
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
			measureText: () => ({ width: 8 }),
			drawImage: () => {},
			fillRect(this: { fillStyle: unknown }) {
				fills.push(this.fillStyle);
			},
		})) as never);
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement, done, mimeType) {
			done(new Blob([new Uint8Array(Math.ceil(this.width * this.height * 0.1))], { type: mimeType! }));
		});
		document.documentElement.dataset.theme = theme;
		document.documentElement.style.setProperty("--color-page", theme === "dark" ? "#181816" : "#ffffff");
		const got: ClientMessage[] = [];
		const agent = makeAgent({ agentId: "ag-1", runState });
		await mountWorkspacePage({
			role: "admin",
			waitForCatalog: true,
			agents: [agent],
			capabilities: ["terminal", "files", "agent"],
			initialPath: path ?? "/workspace/n1/agent:ag-1",
			onMessage: (msg, node) => {
				if (msg.type === "agent.command" || msg.type === "agent.spawn") got.push(msg);
				if (msg.type !== "agent.spawn") return false;
				reply(node, msg.id, { agent: makeAgent({ agentId: msg.agentId!, runState: "running" }), attached: true, promptAccepted: true });
				return true;
			},
		});
		return { got, fills };
	};
	const attach = async () => {
		await waitFor(() => expect(area()?.disabled).toBe(false));
		await type("Look");
		fireEvent.change(document.querySelector("[data-composer-file-input]")!, {
			target: { files: [new File([new Uint8Array(3_000_000)], "a.png", { type: "image/png" })] },
		});
		await waitFor(() => expect(tiles()).toBe(1));
		await ready();
	};
	const press = () => act(async () => void fireEvent.click(document.querySelector("[data-composer-send]")!));

	it.each([
		["steer", "light", "#ffffff"],
		["follow_up", "dark", "#181816"],
	] as const)("as %s, on the ground of the %s page", async (delivery, theme, ground) => {
		const { got, fills } = await page(theme, "running");
		await attach();
		if (delivery === "follow_up") {
			fireEvent.click(document.querySelector("[data-composer-delivery]")!);
			fireEvent.click(
				await waitFor(() => document.querySelector("[data-delivery-option=follow_up]") ?? Promise.reject(new Error("no menu"))),
			);
		}
		await press();
		await waitFor(() => expect(got).toHaveLength(1));
		expect(got[0]).toMatchObject({ command: { type: delivery, message: "Look", images: [{ mimeType: "image/webp" }] } });
		expect(new Set(fills)).toEqual(new Set([ground]));
	});

	it("as the first prompt of a new agent", async () => {
		const { got } = await page("light", "idle", "/workspace/n1");
		fireEvent.click(await waitFor(() => document.querySelector("[data-new-rpc-agent]") ?? Promise.reject(new Error("no button"))));
		await waitFor(() => expect(document.querySelector("[data-draft-thread]")).not.toBeNull());
		await attach();
		await press();
		await waitFor(() => expect(got).toHaveLength(1));
		const images = (got[0] as Extract<ClientMessage, { type: "agent.spawn" }>).initialPrompt!.images!;
		expect([images.length, images[0]!.mimeType, images[0]!.data.length <= MAX]).toEqual([1, "image/webp", true]);
	});
});
