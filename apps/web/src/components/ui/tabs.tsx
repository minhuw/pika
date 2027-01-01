/**
 * shadcn/ui's tabs (Base UI flavour, `registry/bases/base/ui/tabs.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's Graphite Flat Compact tokens across three variants: borderless `pill` tabs (workspace chrome), hairline
 * `underline` tabs (trace inspector), and `bare` structural tabs (custom tab strips such as closable file tabs).
 */
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cva, type VariantProps } from "class-variance-authority";
import { createContext, useContext } from "react";
import { cn } from "./utils";

export type TabsVariant = "pill" | "underline" | "bare";

const TabsVariantContext = createContext<TabsVariant>("pill");

const tabsListVariants = cva("relative flex min-w-0 shrink-0 items-center", {
	variants: {
		variant: {
			pill: "gap-0.5",
			underline: "h-7 gap-4 border-b border-line bg-sidebar/60 px-4",
			bare: "gap-0.5",
		},
	},
	defaultVariants: { variant: "pill" },
});

const tabsTabVariants = cva(
	"inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap transition-colors duration-(--dur-fast) outline-none select-none disabled:pointer-events-none disabled:text-faint disabled:[&_*]:text-faint data-disabled:pointer-events-none data-disabled:text-faint data-disabled:[&_*]:text-faint data-active:disabled:text-faint data-active:data-disabled:text-faint motion-reduce:transition-none",
	{
		variants: {
			variant: {
				pill: "h-7 rounded-sm px-2.5 text-ui text-muted hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph data-active:bg-active data-active:font-medium data-active:text-ink",
				underline:
					"relative h-full text-ui font-medium text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph data-active:text-ink after:pointer-events-none after:absolute after:inset-x-0 after:bottom-[-1px] after:h-[2px] after:bg-transparent after:transition-colors data-active:after:bg-[var(--tab-accent,var(--color-accent))]",
				bare: "text-left focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
			},
		},
		defaultVariants: { variant: "pill" },
	},
);

function Tabs({ className, ...props }: TabsPrimitive.Root.Props) {
	return (
		<TabsPrimitive.Root
			data-slot="tabs"
			className={typeof className === "function" ? (state) => cn(className(state)) : cn(className)}
			{...props}
		/>
	);
}

function TabsList({ className, variant = "pill", ...props }: TabsPrimitive.List.Props & VariantProps<typeof tabsListVariants>) {
	const resolvedVariant: TabsVariant = variant ?? "pill";
	const base = tabsListVariants({ variant: resolvedVariant });
	return (
		<TabsVariantContext.Provider value={resolvedVariant}>
			<TabsPrimitive.List
				data-slot="tabs-list"
				data-variant={resolvedVariant}
				className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
				{...props}
			/>
		</TabsVariantContext.Provider>
	);
}

function TabsTab({ className, variant, ...props }: TabsPrimitive.Tab.Props & VariantProps<typeof tabsTabVariants>) {
	const inheritedVariant = useContext(TabsVariantContext);
	const resolvedVariant: TabsVariant = variant ?? inheritedVariant;
	const base = tabsTabVariants({ variant: resolvedVariant });
	return (
		<TabsPrimitive.Tab
			data-slot="tabs-tab"
			data-variant={resolvedVariant}
			className={typeof className === "function" ? (state) => cn(base, className(state)) : cn(base, className)}
			{...props}
		/>
	);
}

function TabsPanel({ className, ...props }: TabsPrimitive.Panel.Props) {
	return (
		<TabsPrimitive.Panel
			data-slot="tabs-panel"
			className={typeof className === "function" ? (state) => cn("outline-none", className(state)) : cn("outline-none", className)}
			{...props}
		/>
	);
}

const TABS_INDICATOR =
	"pointer-events-none absolute bottom-[-1px] left-0 h-[2px] w-(--active-tab-width) translate-x-(--active-tab-left) bg-[var(--tab-accent,var(--color-accent))] transition-[translate,width] duration-(--dur-fast) ease-(--ease-out-expo) motion-reduce:transition-none";

function TabsIndicator({ className, ...props }: TabsPrimitive.Indicator.Props) {
	return (
		<TabsPrimitive.Indicator
			data-slot="tabs-indicator"
			className={typeof className === "function" ? (state) => cn(TABS_INDICATOR, className(state)) : cn(TABS_INDICATOR, className)}
			{...props}
		/>
	);
}

export { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab, tabsListVariants, tabsTabVariants };
