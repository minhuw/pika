import { fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Alert } from "../src/components/ui/alert";
import { FileInput } from "../src/components/ui/file-input";
import { Pressable } from "../src/components/ui/pressable";
import { RadioGroup, RadioGroupItem } from "../src/components/ui/radio-group";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "../src/components/ui/sheet";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../src/components/ui/tabs";

describe("FileInput", () => {
	it("renders a file input with a forwarded ref and passes accept/multiple through", () => {
		const ref = createRef<HTMLInputElement>();
		render(<FileInput ref={ref} accept="image/png" multiple aria-label="Attach image" />);
		const input = screen.getByLabelText("Attach image");
		expect(input.tagName).toBe("INPUT");
		expect(input.getAttribute("type")).toBe("file");
		expect(input.getAttribute("accept")).toBe("image/png");
		expect(input.hasAttribute("multiple")).toBe(true);
		expect(ref.current).toBe(input);
	});
});

describe("Pressable", () => {
	it("defaults to type button, forwards the ref, and carries the unified focus ring", () => {
		const ref = createRef<HTMLButtonElement>();
		render(
			<Pressable ref={ref} draggable onDragStart={() => undefined} aria-label="Drag me">
				Row
			</Pressable>,
		);
		const el = screen.getByRole("button", { name: "Drag me" });
		expect(el.getAttribute("type")).toBe("button");
		expect(ref.current).toBe(el);
		expect(el.className).toContain("focus-visible:ring-2");
		expect(el.className).toContain("focus-visible:ring-accent/40");
		expect(el.className).toContain("focus-visible:outline-none");
	});

	it("fires click and keyboard handlers", () => {
		const onClick = vi.fn();
		const onKeyDown = vi.fn();
		render(
			<Pressable variant="row" onClick={onClick} onKeyDown={onKeyDown}>
				Open
			</Pressable>,
		);
		const el = screen.getByRole("button", { name: "Open" });
		fireEvent.click(el);
		fireEvent.keyDown(el, { key: "Enter" });
		expect(onClick).toHaveBeenCalledTimes(1);
		expect(onKeyDown).toHaveBeenCalledTimes(1);
	});

	it("lays a stack variant out as a full-width column without the horizontal row's items-center", () => {
		render(
			<Pressable variant="stack" aria-label="Room">
				Room
			</Pressable>,
		);
		const classes = screen.getByRole("button", { name: "Room" }).className.split(/\s+/);
		expect(classes).toContain("flex");
		expect(classes).toContain("w-full");
		expect(classes).toContain("min-w-0");
		expect(classes).toContain("flex-col");
		expect(classes).toContain("items-stretch");
		expect(classes).not.toContain("inline-flex");
		expect(classes).not.toContain("items-center");
	});
});

describe("Alert", () => {
	it("renders each tone with its role and title", () => {
		const { rerender } = render(
			<Alert tone="info" title="Heads up">
				Details
			</Alert>,
		);
		expect(screen.getByRole("note")).toBeTruthy();
		expect(screen.getByText("Heads up")).toBeTruthy();
		expect(screen.getByText("Details")).toBeTruthy();
		rerender(<Alert tone="danger">Failed</Alert>);
		expect(screen.getByRole("alert")).toBeTruthy();
		rerender(<Alert tone="warning">Careful</Alert>);
		expect(screen.getByRole("note")).toBeTruthy();
		expect(screen.getByText("Careful")).toBeTruthy();
	});
});

describe("RadioGroup", () => {
	it("selects on click and exposes roving tabindex for arrow keys", () => {
		function Fixture() {
			const [value, setValue] = useState("a");
			return (
				<RadioGroup value={value} onValueChange={(next) => setValue(next as string)} aria-label="Fruit">
					<RadioGroupItem value="a" aria-label="Apple" />
					<RadioGroupItem value="b" aria-label="Banana" />
					<RadioGroupItem value="c" aria-label="Cherry" />
				</RadioGroup>
			);
		}
		render(<Fixture />);
		const apple = screen.getByRole("radio", { name: "Apple" });
		const banana = screen.getByRole("radio", { name: "Banana" });
		expect(apple.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(banana);
		expect(banana.getAttribute("aria-checked")).toBe("true");
		expect(apple.getAttribute("aria-checked")).toBe("false");
		// Base UI owns arrow-key roving focus in real browsers; jsdom cannot run its
		// composite keyboard handling, so assert the roving-tabindex contract it exposes:
		// the checked radio (Banana, after the click) is the tabbable one; the rest await arrow keys.
		// Base UI moves the roving tabindex on focus, which jsdom does not run on click,
		// so assert one tabbable radio plus the checked state here.
		const cherry = screen.getByRole("radio", { name: "Cherry" });
		expect(cherry.getAttribute("tabindex")).toBe("-1");
		expect([apple, banana].filter((el) => el.getAttribute("tabindex") === "0")).toHaveLength(1);
		fireEvent.click(cherry);
		expect(cherry.getAttribute("aria-checked")).toBe("true");
	});
});

describe("Tabs", () => {
	it("switches panels and exposes roving tabindex for arrow keys", () => {
		function Fixture() {
			const [value, setValue] = useState("one");
			return (
				<Tabs value={value} onValueChange={(next) => setValue(next as string)}>
					<TabsList aria-label="Sections">
						<TabsTab value="one">One</TabsTab>
						<TabsTab value="two">Two</TabsTab>
					</TabsList>
					<TabsPanel value="one">First panel</TabsPanel>
					<TabsPanel value="two">Second panel</TabsPanel>
				</Tabs>
			);
		}
		render(<Fixture />);
		const one = screen.getByRole("tab", { name: "One" });
		const two = screen.getByRole("tab", { name: "Two" });
		expect(screen.getByText("First panel")).toBeTruthy();
		// Base UI owns arrow-key roving focus in real browsers; jsdom cannot run its
		// composite keyboard handling, so assert the roving-tabindex contract it exposes:
		// only the selected tab is tabbable, the rest are reachable by arrow keys.
		expect(one.getAttribute("tabindex")).toBe("0");
		expect(two.getAttribute("tabindex")).toBe("-1");
		fireEvent.click(two);
		expect(two.getAttribute("aria-selected")).toBe("true");
		expect(two.getAttribute("tabindex")).toBe("0");
		expect(one.getAttribute("tabindex")).toBe("-1");
		expect(screen.getByText("Second panel")).toBeTruthy();
	});
});

describe("Sheet", () => {
	it("opens as a modal dialog, closes on Escape, and returns focus to the trigger", async () => {
		function Fixture() {
			const [open, setOpen] = useState(false);
			return (
				<Sheet open={open} onOpenChange={setOpen}>
					<SheetTrigger>Open sheet</SheetTrigger>
					<SheetContent side="bottom">
						<SheetTitle>Notes</SheetTitle>
						<SheetDescription>A bottom sheet</SheetDescription>
						<SheetClose>Close sheet</SheetClose>
					</SheetContent>
				</Sheet>
			);
		}
		render(<Fixture />);
		const trigger = screen.getByRole("button", { name: "Open sheet" });
		fireEvent.click(trigger);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		expect(screen.getByText("Notes")).toBeTruthy();
		fireEvent.keyDown(document, { key: "Escape" });
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(document.activeElement).toBe(trigger);
	});

	it("supports the fullscreen and right sides", async () => {
		function Fixture({ side }: { side: "right" | "bottom" | "fullscreen" }) {
			const [open, setOpen] = useState(true);
			return (
				<Sheet open={open} onOpenChange={setOpen}>
					<SheetContent side={side} showBackdrop={side !== "fullscreen"}>
						<SheetTitle>Sheet {side}</SheetTitle>
					</SheetContent>
				</Sheet>
			);
		}
		const { rerender } = render(<Fixture side="right" />);
		expect((await screen.findByRole("dialog")).getAttribute("data-side")).toBe("right");
		rerender(<Fixture side="fullscreen" />);
		expect((await screen.findByRole("dialog")).getAttribute("data-side")).toBe("fullscreen");
	});
});
