// @vitest-environment jsdom
/** Unit tests for `useField` and `OutboxField` over `@pika/outbox`'s `OpenField`. */
import { createMemoryDevice, type Device, type Holder, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discardFieldEntry, finishFields, OutboxField, returnedFieldEntries, settleFieldEntry, useField } from "../src/lib/useField";

const ADDRESS = "doc:field-test";

const openHolders: Holder[] = [];
const openOutboxes: Outbox[] = [];

afterEach(async () => {
	cleanup();
	for (const holder of openHolders.splice(0)) await holder.close().catch(() => {});
	for (const outbox of openOutboxes.splice(0)) outbox.dispose();
});

async function openOnDevice(device: Device, address = ADDRESS) {
	const outbox = new Outbox(device, { openThrottleMs: 0, retryMs: 20 });
	openOutboxes.push(outbox);
	const holder = outbox.open(address);
	openHolders.push(holder);
	await holder.ready;
	return { outbox, holder };
}

function TestInput({
	holder,
	fieldKey = "cell:1",
	value,
	check,
	write,
	onEnd,
}: {
	holder: Holder;
	fieldKey?: string;
	value: string;
	check?: (words: string) => string | undefined;
	write: (words: string) => string | undefined;
	onEnd?: () => void;
}) {
	const field = useField(holder, {
		key: fieldKey,
		label: "Cell A1",
		value,
		...(check && { check }),
		write,
		...(onEnd && { onEnd }),
	});
	return (
		<div>
			<input
				aria-label="Field"
				aria-invalid={field.reason !== undefined}
				value={field.words}
				onChange={(e) => field.type(e.target.value)}
				onBlur={field.commit}
				onKeyDown={(e) => {
					if (e.nativeEvent.isComposing || e.keyCode === 229) return;
					if (e.key === "Enter") field.commit();
					if (e.key === "Escape") field.discard();
				}}
			/>
			{field.reason && <p role="alert">{field.reason}</p>}
			{field.unkept && <p data-unkept="">Unkept</p>}
		</div>
	);
}

describe("useField over OpenField", () => {
	it("writes nothing when untouched and removes entry on valid commit", async () => {
		const device = createMemoryDevice();
		const { holder } = await openOnDevice(device);
		const write = vi.fn(() => undefined);
		const view = render(<TestInput holder={holder} value="10" write={write} />);
		expect(holder.entries.get()).toEqual([]);
		view.unmount();
		expect(write).not.toHaveBeenCalled();
		expect(holder.entries.get()).toEqual([]);

		render(<TestInput holder={holder} value="10" write={write} />);
		const input = screen.getByLabelText<HTMLInputElement>("Field");
		fireEvent.change(input, { target: { value: "25" } });
		expect(holder.entries.get()).toMatchObject([{ kind: "field", key: "cell:1", state: "open", words: "25" }]);
		fireEvent.blur(input);
		expect(write).toHaveBeenCalledWith("25");
		expect(holder.entries.get()).toEqual([]);
	});

	it("returns invalid words on unmount, resumes them after reload, and clears them on fix or Escape", async () => {
		const device = createMemoryDevice();
		const first = await openOnDevice(device);
		const notNum = (w: string) => (Number.isFinite(Number(w)) ? undefined : "this is not a number");
		let saved = "10";
		const write = (w: string) => {
			const problem = notNum(w);
			if (problem) return problem;
			saved = w;
			return undefined;
		};
		const view = render(<TestInput holder={first.holder} value={saved} check={notNum} write={write} />);
		fireEvent.change(screen.getByLabelText("Field"), { target: { value: "12 apples" } });
		// Open while editing -> not listed in returned entries yet.
		expect(returnedFieldEntries(first.holder)).toEqual([]);
		view.unmount();
		expect(returnedFieldEntries(first.holder)).toMatchObject([
			{ key: "cell:1", label: "Cell A1", text: "12 apples", reason: "this is not a number" },
		]);
		await first.holder.flush();
		await first.holder.close();

		// Reload in a new window: returned entry resumes into the reopened field and leaves "Only here".
		const second = await openOnDevice(device);
		expect(returnedFieldEntries(second.holder)).toHaveLength(1);
		render(<TestInput holder={second.holder} value={saved} check={notNum} write={write} />);
		await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Field").value).toBe("12 apples"));
		expect(screen.getByLabelText("Field").getAttribute("aria-invalid")).toBe("true");
		expect(returnedFieldEntries(second.holder)).toEqual([]);

		// Fixing and committing removes the entry for good.
		fireEvent.change(screen.getByLabelText("Field"), { target: { value: "12" } });
		fireEvent.blur(screen.getByLabelText("Field"));
		expect(saved).toBe("12");
		await second.holder.flush();
		expect(second.holder.entries.get()).toEqual([]);
	});

	it("keeps open words across reload (claiming previous holder turns open -> returned)", async () => {
		const device = createMemoryDevice();
		const first = await openOnDevice(device);
		render(<TestInput holder={first.holder} value="old" write={() => undefined} />);
		fireEvent.change(screen.getByLabelText("Field"), { target: { value: "mid-edit" } });
		await first.holder.flush();
		// Close holder directly while field is still mounted (like a tab kill/reload without blur).
		await first.holder.close();
		cleanup();

		const second = await openOnDevice(device);
		await waitFor(() => expect(returnedFieldEntries(second.holder)).toHaveLength(1));
		expect(returnedFieldEntries(second.holder)[0]).toMatchObject({ key: "cell:1", text: "mid-edit" });
	});

	it("protects IME composition over a selection when pagehide fires mid-composition", async () => {
		const { holder } = await openOnDevice(createMemoryDevice());
		const writes: string[] = [];
		render(<TestInput holder={holder} value="Hello world" write={(w) => void writes.push(w)} />);
		const input = screen.getByLabelText<HTMLInputElement>("Field");
		input.focus();
		input.setSelectionRange(0, input.value.length);
		fireEvent.compositionStart(input);
		// Simulate IME clearing selection before compositionend while pagehide fires.
		fireEvent.change(input, { target: { value: "" } });
		act(() => void window.dispatchEvent(new Event("pagehide")));
		// wholeWords restored "Hello world" (equal to began), so empty gap was NOT written!
		expect(writes).toEqual([]);
		fireEvent.compositionEnd(input);
	});

	it("marks unkept when storage is full without stopping typing", async () => {
		const mem = createMemoryDevice();
		const fullDevice: Device = {
			...mem,
			casWrite: () => Promise.reject(new DOMException("full", "QuotaExceededError")),
			saveCopy: () => false,
		};
		const { holder } = await openOnDevice(fullDevice);

		render(<TestInput holder={holder} value="1" write={() => undefined} />);
		fireEvent.change(screen.getByLabelText("Field"), { target: { value: "99" } });
		await waitFor(() => expect(screen.queryByText("Unkept")).not.toBeNull());
		expect(screen.getByLabelText<HTMLInputElement>("Field").value).toBe("99");
		expect(holder.atRisk.get()).toBe(true);
	});

	it("supports OutboxField.lost, finishFields, settleFieldEntry, and discardFieldEntry", async () => {
		const { holder } = await openOnDevice(createMemoryDevice());
		const owner = {};
		const written: string[] = [];
		const f1 = new OutboxField(
			holder,
			() => ({ key: "f1", label: "Formula", write: (w) => void written.push(w) }),
			"x",
			() => f1.leave(),
			{ owner, where: "on page 1" },
		);
		f1.open();
		f1.typed("x + 1");
		finishFields(owner);
		expect(written).toEqual(["x + 1"]);
		expect(holder.entries.get()).toEqual([]);

		const f2 = new OutboxField(
			holder,
			() => ({ key: "title", label: "Title", write: () => "conflict" }),
			"Old",
			() => {},
			{ kind: "title" },
		);
		f2.open();
		f2.typed("New");
		f2.lost("deleted elsewhere");
		expect(returnedFieldEntries(holder, ["title"])).toMatchObject([{ key: "title", text: "New", reason: "deleted elsewhere" }]);

		// Settle removes matching returned title.
		settleFieldEntry(holder, "title", "New", "title");
		await holder.flush();
		expect(returnedFieldEntries(holder, ["title"])).toEqual([]);

		// Discard removes an arbitrary returned field entry.
		const f3 = new OutboxField(
			holder,
			() => ({ key: "f3", label: "Note", write: () => "gone" }),
			"a",
			() => {},
		);
		f3.open();
		f3.typed("b");
		f3.leave();
		const [entry] = returnedFieldEntries(holder);
		expect(entry).toBeDefined();
		expect(await discardFieldEntry(holder, entry!.id)).toBe(true);
		await holder.flush();
		expect(returnedFieldEntries(holder)).toEqual([]);
	});
});
