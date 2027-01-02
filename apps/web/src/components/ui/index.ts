/**
 * Canonical Pika UI primitive and composite library (`apps/web/src/components/ui/`), built on `@base-ui/react` + CVA + Tailwind 4.
 * Internal files in `components/ui/` import sibling modules directly (never `./index`) to avoid circular dependencies.
 */
export { ActionRow, type ActionRowMenuItem, type ActionRowProps } from "./action-row";
export { Alert, type AlertProps, type AlertTone } from "./alert";
export {
	AlertDialog,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogTitle,
} from "./alert-dialog";
export { Autocomplete, AutocompleteInput, AutocompleteItem, AutocompleteList } from "./autocomplete";
export { Badge, badgeVariants } from "./badge";
export { Button, type ButtonProps, buttonVariants, IconButton, type IconButtonProps } from "./button";
export { Callout, DismissibleNotice, type Tone } from "./callout";
export { Checkbox, CheckboxIndicator, type CheckboxIndicatorProps, type CheckboxProps } from "./checkbox";
export { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./collapsible";
export {
	Combobox,
	ComboboxCollection,
	ComboboxContent,
	ComboboxEmpty,
	ComboboxGroup,
	ComboboxGroupLabel,
	ComboboxInput,
	ComboboxItem,
	ComboboxItemIndicator,
	ComboboxList,
	ComboboxSeparator,
	ComboboxTrigger,
	ComboboxValue,
	useComboboxFilter,
} from "./combobox";
export {
	ComposerFrame,
	type ComposerFrameProps,
	ComposerSubmitButton,
	type ComposerSubmitButtonProps,
} from "./composer-frame";
export { ConfirmDialog } from "./confirm-dialog";
export {
	DIALOG_BACKDROP,
	DIALOG_SHEET,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "./dialog";
export {
	DRAWER_BACKDROP,
	Drawer,
	DrawerBackdrop,
	DrawerClose,
	DrawerContent,
	DrawerDescription,
	type DrawerSide,
	DrawerTitle,
	DrawerTrigger,
} from "./drawer";
export {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "./dropdown-menu";
export { EmptyState, ErrorState } from "./empty-state";
export { FileInput, type FileInputProps } from "./file-input";
export {
	Field,
	type FieldProps,
	FormError,
	type FormErrorProps,
	FormField,
	type FormFieldProps,
	firstFieldError,
	firstFormError,
} from "./form-field";
export { INPUT, Input, type InputProps } from "./input";
export { ModalSurface, type ModalSurfaceProps } from "./modal-surface";
export { OptionRow, type OptionRowKind, type OptionRowProps } from "./option-row";
export { PAGE_COLUMN, Page, PageTitle } from "./page";
export { PaneHeader, type PaneHeaderProps } from "./pane-header";
export { Popover, PopoverContent, PopoverTrigger } from "./popover";
export { PortalContainer, usePortalContainer } from "./portal";
export { Pressable, type PressableProps, pressableVariants } from "./pressable";
export { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "./preview-card";
export { Properties, type Property } from "./properties";
export {
	RadioGroup,
	RadioGroupIndicator,
	type RadioGroupIndicatorProps,
	RadioGroupItem,
	type RadioGroupItemProps,
	type RadioGroupProps,
} from "./radio-group";
export { SaveBar, type SaveBarProps } from "./save-bar";
export {
	Disclosure,
	type DisclosureProps,
	Row,
	RowList,
	type RowListProps,
	type RowProps,
	Section,
	type SectionProps,
} from "./section";
export {
	SegmentedControl,
	SegmentedControlItem,
	type SegmentedControlItemProps,
	type SegmentedControlProps,
	type SegmentedOption,
} from "./segmented-control";
export {
	Select,
	SelectContent,
	SelectGroup,
	SelectIcon,
	SelectItem,
	SelectLabel,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
	selectTriggerVariants,
} from "./select";
export {
	Sheet,
	SheetClose,
	SheetContent,
	type SheetContentProps,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	type SheetSide,
	SheetTitle,
	SheetTrigger,
} from "./sheet";
export { Skeleton, SkeletonLines } from "./skeleton";
export {
	AttentionCount,
	type AttentionCountProps,
	MetaLine,
	type MetaLineProps,
	StatusDot,
	type StatusDotProps,
	StatusLabel,
	type StatusLabelProps,
	type StatusTone,
} from "./status";
export {
	STATUS_BAR_ITEM,
	STATUS_BAR_STATIC,
	StatusBar,
	StatusBarGroup,
	StatusBarItem,
	StatusBarText,
} from "./status-bar";
export { Switch } from "./switch";
export {
	Tabs,
	TabsIndicator,
	TabsList,
	TabsPanel,
	TabsTab,
	type TabsVariant,
	tabsListVariants,
	tabsTabVariants,
} from "./tabs";
export { TEXTAREA, Textarea, type TextareaProps } from "./textarea";
export {
	type AppToastData,
	AppToastProvider,
	createToastManager,
	type ShowToastOptions,
	Toast,
	ToastAction,
	type ToastController,
	ToastProvider,
	ToastTitle,
	ToastViewport,
	toast,
	useToast,
	useToastManager,
} from "./toast";
export { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants, toggleGroupVariants } from "./toggle-group";
export { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
export { TooltipSurface, type TooltipSurfaceProps } from "./tooltip-surface";
export { cn } from "./utils";
