import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ActionRow,
	AppToastProvider,
	Badge,
	Button,
	ComposerFrame,
	ComposerSubmitButton,
	Disclosure,
	Field,
	IconButton,
	Input,
	MetaLine,
	PaneHeader,
	Row,
	RowList,
	SaveBar,
	Section,
	SegmentedControl,
	SegmentedControlItem,
	StatusDot,
	StatusLabel,
	Switch,
	Textarea,
	useToast,
} from "../src/components/ui";

afterEach(cleanup);

function ToastEmitter() {
	const toast = useToast();
	return (
		<Button variant="secondary" onClick={() => toast.show("Settings saved", { timeout: 2200, data: { settingsToast: true } })}>
			Emit toast
		</Button>
	);
}

function ControlledDisclosureHarness() {
	const [open, setOpen] = useState(false);
	return (
		<Disclosure
			variant="row"
			open={open}
			onOpenChange={setOpen}
			title="Advanced options"
			subtitle="Paths and keys"
			badge={<Badge>Optional</Badge>}
		>
			<div>Hidden panel details</div>
		</Disclosure>
	);
}

describe("Unified components/ui/ Wave A primitives", () => {
	it("renders Button variants, closed-scale sizes, quiet disabled primaries, and IconButton", () => {
		render(
			<div>
				<Button variant="default" disabled>
					Disabled Primary
				</Button>
				<Button variant="secondary" size="xs">
					Soft Secondary
				</Button>
				<Button variant="outline" size="sm">
					Outlined
				</Button>
				<IconButton label="Close pane" size="icon-xs">
					×
				</IconButton>
			</div>,
		);
		const primary = screen.getByRole("button", { name: "Disabled Primary" });
		expect(primary.className).toContain("disabled:bg-soft");
		expect(primary.className).toContain("disabled:text-faint");
		expect(primary.className).toContain("disabled:opacity-100");

		const secondary = screen.getByRole("button", { name: "Soft Secondary" });
		expect(secondary.className).toContain("bg-soft");
		expect(secondary.className).not.toContain("border-line-strong");
		expect(secondary.className).toContain("h-6");

		const iconBtn = screen.getByRole("button", { name: "Close pane" });
		expect(iconBtn.className).toContain("size-6");
	});

	it("defaults Input and Textarea to sans-serif regular weight with explicit mono opt-in and Field wrapper", () => {
		render(
			<Field label="API endpoint" htmlFor="endpoint" hint="HTTPS URL">
				<Input id="endpoint" mono placeholder="https://example.com" />
				<Input aria-label="Display name" placeholder="My Service" />
				<Textarea aria-label="Notes" autoGrow placeholder="Write notes…" />
			</Field>,
		);
		const monoInput = screen.getByLabelText("API endpoint");
		const sansInput = screen.getByLabelText("Display name");
		const textarea = screen.getByLabelText("Notes");

		expect(monoInput.className).toContain("font-mono");
		expect(monoInput.className).toContain("font-normal");
		expect(sansInput.className).toContain("font-sans");
		expect(sansInput.className).toContain("font-normal");
		expect(sansInput.className).not.toContain("font-mono");
		expect(textarea.className).toContain("font-sans");
		expect(textarea.className).toContain("[field-sizing:content]");
		expect(screen.getByText("HTTPS URL")).toBeTruthy();
	});

	it("renders SegmentedControl (declarative and composable) and dark-calibrated Switch", () => {
		const onMode = vi.fn();
		const onView = vi.fn();
		render(
			<div>
				<SegmentedControl
					label="Mode"
					value="auto"
					onChange={onMode}
					options={[
						["auto", "Auto"],
						["off", "Off"],
					]}
				/>
				<SegmentedControl label="View" value="code" onChange={onView} variant="quiet" size="sm">
					<SegmentedControlItem value="code">Code</SegmentedControlItem>
					<SegmentedControlItem value="preview">Preview</SegmentedControlItem>
				</SegmentedControl>
				<Switch aria-label="Enable feature" />
			</div>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Off" }));
		expect(onMode).toHaveBeenCalledWith("off");

		fireEvent.click(screen.getByRole("button", { name: "Preview" }));
		expect(onView).toHaveBeenCalledWith("preview");

		const switchEl = screen.getByRole("switch", { name: "Enable feature" });
		const thumb = switchEl.querySelector<HTMLElement>('[data-slot="switch-thumb"]')!;
		expect(thumb.className).toContain("dark:bg-[#a8a69f]");
	});

	it("renders StatusDot, StatusLabel, MetaLine, PaneHeader, Section/RowList/Row, and Disclosure", () => {
		render(
			<div>
				<PaneHeader title="Workspace" subtitle="main" actions={<StatusLabel tone="green">Online</StatusLabel>} />
				<Section title="General" description="Workspace settings" divider>
					<RowList topBorder>
						<Row title="First row" description="Owned divider" right={<StatusDot tone="blue" pulse label="Running" />} />
						<Row title="Last row" right={<MetaLine items={["macOS", null, "v0.12.0", false, "ready"]} />} />
					</RowList>
					<ControlledDisclosureHarness />
				</Section>
			</div>,
		);
		expect(document.querySelector('[data-slot="pane-header"]')?.className).toContain("h-11");
		expect(screen.getByRole("heading", { name: "General" }).className).toContain("text-section");
		const rowList = document.querySelector<HTMLElement>('[data-slot="row-list"]')!;
		expect(rowList.className).toContain("divide-y");
		for (const row of rowList.querySelectorAll<HTMLElement>('[data-slot="row"]')) {
			expect(row.className).not.toContain("border-b");
		}
		expect(screen.getByText("macOS")).toBeTruthy();
		expect(screen.getByText("v0.12.0")).toBeTruthy();

		const trigger = screen.getByRole("button", { name: /Advanced options/ });
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("Hidden panel details")).toBeTruthy();
	});

	it("renders ActionRow with overflow menu, SaveBar flex footer, ComposerFrame, and root Toast", async () => {
		const onDelete = vi.fn();
		const onSave = vi.fn();
		const onDiscard = vi.fn();

		render(
			<AppToastProvider>
				<ActionRow
					title="pika"
					meta={["mac-studio", "main"]}
					action={
						<Button variant="secondary" size="xs">
							Open
						</Button>
					}
					menuItems={[{ id: "delete", label: "Delete", destructive: true, onSelect: onDelete }]}
				/>
				<ComposerFrame
					topStrip={<Badge>Context</Badge>}
					controlsLeft={
						<Button variant="ghost" size="xs">
							Model
						</Button>
					}
					controlsRight={<ComposerSubmitButton label="Send message">↑</ComposerSubmitButton>}
				>
					<Textarea aria-label="Prompt" autoGrow />
				</ComposerFrame>
				<SaveBar dirty onDiscard={onDiscard} onSave={onSave} />
				<ToastEmitter />
			</AppToastProvider>,
		);

		const saveBar = document.querySelector<HTMLElement>('[data-slot="save-bar"]')!;
		expect(saveBar.className).toContain("shrink-0");
		expect(saveBar.className).not.toContain("fixed");
		expect(saveBar.className).not.toContain("sticky");

		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(onSave).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect(onDiscard).toHaveBeenCalledTimes(1);

		const submit = screen.getByRole("button", { name: "Send message" });
		expect(submit.className).toContain("rounded-full");
		expect(submit.className).toContain("size-7");

		fireEvent.click(screen.getByRole("button", { name: "More actions" }));
		const delItem = await screen.findByRole("menuitem", { name: "Delete" });
		fireEvent.click(delItem);
		expect(onDelete).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: "Emit toast" }));
		await waitFor(() => {
			expect(document.querySelector("[data-settings-toast]")?.textContent).toContain("Settings saved");
		});
	});
});
