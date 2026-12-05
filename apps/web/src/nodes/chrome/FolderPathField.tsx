import { type FocusEvent, type InputHTMLAttributes, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icons } from "../../components/icons";
import { Autocomplete, AutocompleteInput, AutocompleteItem, AutocompleteList } from "../../components/ui-shadcn/autocomplete";
import { Button } from "../../components/ui-shadcn/button";
import { Input } from "../../components/ui-shadcn/input";
import { cn } from "../../components/ui-shadcn/utils";
import { homePath } from "../client";
import { expandHome } from "../files";
import { FolderPickerDialog, type FolderQuickRoot, normalizeFolderPath, resolveAbsFolderPath } from "./FolderPickerDialog";

export type { FolderQuickRoot };

export interface FolderPathFieldProps {
	id?: string;
	value: string;
	onChange: (next: string) => void;
	home: string;
	nodeName: string;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	/** Optional override invoked with the selected absolute path when chosen via `Browse…` (native or remote dialog). */
	onBrowseSelect?: (selectedAbsPath: string) => void;
	quickRoots?: readonly FolderQuickRoot[];
	placeholder?: string;
	disabled?: boolean;
	autoFocus?: boolean;
	invalid?: boolean;
	compact?: boolean;
	inlineSuggestions?: boolean;
	browseTitle?: string;
	browseConfirmLabel?: string;
	inputTestAttr?: string;
	inputProps?: InputHTMLAttributes<HTMLInputElement> & Record<string, unknown>;
	onEnterSubmit?: () => void;
	className?: string;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Format an absolute path using `~` shorthand whenever it lies inside `home`. */
export function formatDisplayPath(path: string, home: string): string {
	const normalized = normalizeFolderPath(path);
	if (!normalized) return "";
	const normalizedHome = normalizeFolderPath(home);
	return homePath(normalized, normalizedHome || undefined);
}

/** A typed path split at its last slash: the folder to list, and the start of the name typed in it. */
function completionParts(value: string): { dir: string; prefix: string } | undefined {
	const slash = value.lastIndexOf("/");
	if (slash < 0) return undefined;
	return { dir: value.slice(0, slash + 1), prefix: value.slice(slash + 1) };
}

/** The folders of `names` a prefix starts (case aside); hidden ones only when the prefix starts with a dot. */
function matchFolders(names: readonly string[], prefix: string, limit = 50): string[] {
	const lower = prefix.toLowerCase();
	return names.filter((name) => (prefix.startsWith(".") || !name.startsWith(".")) && name.toLowerCase().startsWith(lower)).slice(0, limit);
}

/**
 * Reusable hybrid folder path field combining:
 * - `~`-aware folder autocomplete backed by `listFolders` (cached per directory)
 * - Native OS directory picker via `onPickNative` on Electron Desktop for the local node
 * - In-app `FolderPickerDialog` over `listFolders` for Web browsers, remote nodes, and native-picker fallback
 */
export function FolderPathField({
	id,
	value,
	onChange,
	home,
	nodeName,
	listFolders,
	onPickNative,
	onBrowseSelect,
	quickRoots,
	placeholder,
	disabled = false,
	autoFocus = false,
	invalid = false,
	compact = false,
	inlineSuggestions = false,
	browseTitle,
	browseConfirmLabel,
	inputTestAttr,
	inputProps,
	onEnterSubmit,
	className,
}: FolderPathFieldProps) {
	const fallbackId = useId();
	const inputId = id ?? `${fallbackId}-folder-path`;
	const inputRef = useRef<HTMLInputElement>(null);
	const nativePickingRef = useRef(false);

	const [folders, setFolders] = useState<{ dir: string; names: string[] }>();
	const [picked, setPicked] = useState<string>();
	const [focused, setFocused] = useState(false);
	const [suggestionsDismissed, setSuggestionsDismissed] = useState(() => Boolean(autoFocus && !inlineSuggestions));
	const [nativePicking, setNativePicking] = useState(false);
	const [nativeError, setNativeError] = useState<string>();
	const [pickerOpen, setPickerOpen] = useState(false);
	const [pickerInitialPath, setPickerInitialPath] = useState(() => resolveAbsFolderPath(value, home));

	const cacheRef = useRef<{
		source: ((dir: string) => Promise<string[]>) | undefined;
		nodeName: string;
		map: Map<string, Promise<string[]>>;
	}>({
		source: listFolders,
		nodeName,
		map: new Map(),
	});

	const parts = completionParts(value);
	const dir = parts ? expandHome(parts.dir.length > 1 ? parts.dir.slice(0, -1) : parts.dir, home) : undefined;

	useEffect(() => {
		if (!listFolders || !dir || disabled || (!inlineSuggestions && (!focused || suggestionsDismissed))) return;
		if (cacheRef.current.source !== listFolders || cacheRef.current.nodeName !== nodeName) {
			cacheRef.current = { source: listFolders, nodeName, map: new Map() };
		}
		let current = true;
		let request = cacheRef.current.map.get(dir);
		if (!request) {
			request = listFolders(dir).catch(() => []);
			cacheRef.current.map.set(dir, request);
		}
		void request.then((names) => {
			if (current) setFolders({ dir, names });
		});
		return () => {
			current = false;
		};
	}, [dir, disabled, focused, inlineSuggestions, listFolders, nodeName, suggestionsDismissed]);

	const suggestions = useMemo(
		() =>
			listFolders && parts && folders && folders.dir === dir
				? matchFolders(folders.names, parts.prefix).map((name) => ({ name, path: `${parts.dir}${name}/` }))
				: [],
		[dir, folders, listFolders, parts],
	);

	const dropdownOpen = !inlineSuggestions && focused && !disabled && !pickerOpen && !suggestionsDismissed && suggestions.length > 0;
	const canBrowse = Boolean(onPickNative || listFolders);

	const complete = (path: string) => {
		onChange(path);
		setPicked(undefined);
		setNativeError(undefined);
		setSuggestionsDismissed(false);
	};

	const {
		className: extraInputClassName,
		onKeyDown: extraOnKeyDown,
		onFocus: extraOnFocus,
		onBlur: extraOnBlur,
		onChange: _ignoredOnChange,
		...restInputProps
	} = inputProps ?? {};

	const testAttrProps: Record<string, unknown> = inputTestAttr
		? { [inputTestAttr.startsWith("data-") ? inputTestAttr : `data-${inputTestAttr}`]: "" }
		: {};

	const handleFocus = (event: FocusEvent<HTMLInputElement>) => {
		setFocused(true);
		extraOnFocus?.(event);
	};

	const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
		setFocused(false);
		setPicked(undefined);
		extraOnBlur?.(event);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		extraOnKeyDown?.(event);
		if (event.defaultPrevented) return;

		const chosen = suggestions.find((suggestion) => suggestion.path === picked)?.path;

		if (event.key === "ArrowDown" && !inlineSuggestions && suggestionsDismissed) {
			setSuggestionsDismissed(false);
			return;
		}

		if (event.key === "Escape" && dropdownOpen) {
			event.preventDefault();
			event.stopPropagation();
			setSuggestionsDismissed(true);
			setPicked(undefined);
			return;
		}

		if (event.key === "Tab" && suggestions.length > 0 && !event.shiftKey && !suggestionsDismissed) {
			event.preventDefault();
			complete(chosen ?? suggestions[0]!.path);
			return;
		}

		if (event.key === "Enter") {
			if (chosen && (inlineSuggestions || !suggestionsDismissed)) {
				event.preventDefault();
				complete(chosen);
			} else if (onEnterSubmit) {
				event.preventDefault();
				onEnterSubmit();
			}
		}
	};

	const handleBrowse = async () => {
		if (disabled || nativePicking || nativePickingRef.current) return;
		setNativeError(undefined);
		const startDir = resolveAbsFolderPath(value, home);

		if (onPickNative) {
			nativePickingRef.current = true;
			setNativePicking(true);
			try {
				const pickedPath = await onPickNative(startDir);
				if (pickedPath?.trim()) {
					if (onBrowseSelect) onBrowseSelect(pickedPath);
					else onChange(formatDisplayPath(pickedPath, home));
					setPicked(undefined);
					setSuggestionsDismissed(true);
				}
			} catch (error) {
				const message = errorText(error);
				if (listFolders) {
					setNativeError(`Native picker unavailable (${message}); browsing folders on ${nodeName}.`);
					setPickerInitialPath(startDir);
					setPickerOpen(true);
				} else {
					setNativeError(`Could not open folder picker: ${message}`);
				}
			} finally {
				nativePickingRef.current = false;
				setNativePicking(false);
			}
			return;
		}

		if (listFolders) {
			setPickerInitialPath(startDir);
			setPickerOpen(true);
		}
	};

	const handleDialogSelect = (selectedAbsPath: string) => {
		setPickerOpen(false);
		setNativeError(undefined);
		if (onBrowseSelect) onBrowseSelect(selectedAbsPath);
		else onChange(formatDisplayPath(selectedAbsPath, home));
		setPicked(undefined);
		setSuggestionsDismissed(true);
		inputRef.current?.focus();
	};

	const sharedInputClassName = cn("flex-1 font-mono text-[12px]", compact && "h-6 px-2", extraInputClassName);

	const browseButton = canBrowse ? (
		<Button
			type="button"
			variant="outline"
			disabled={disabled || nativePicking}
			onClick={() => void handleBrowse()}
			className={cn(compact ? "h-6 gap-1 px-2 text-[12px]" : "h-7 gap-1.5 px-2.5 text-[12px]")}
			data-folder-browse=""
		>
			<Icons.folder size={compact ? 12 : 13} className="shrink-0 text-muted" />
			<span>{nativePicking ? "Opening…" : "Browse…"}</span>
		</Button>
	) : null;

	return (
		<div className={cn("min-w-0", className)} data-folder-path-field="">
			<div className="relative min-w-0">
				{listFolders ? (
					<Autocomplete
						inline
						open={inlineSuggestions ? true : dropdownOpen}
						mode="none"
						items={suggestions}
						itemToStringValue={(suggestion: { path: string }) => suggestion.path}
						value={value}
						onValueChange={(next) => {
							onChange(next);
							setPicked(undefined);
							setNativeError(undefined);
							setSuggestionsDismissed(false);
						}}
						onItemHighlighted={(suggestion: { path: string } | undefined) => setPicked(suggestion?.path)}
					>
						<div className="flex items-center gap-1.5">
							<AutocompleteInput
								ref={inputRef}
								id={inputId}
								placeholder={placeholder}
								disabled={disabled}
								autoFocus={autoFocus}
								spellCheck={false}
								autoComplete="off"
								aria-invalid={invalid ? true : undefined}
								className={sharedInputClassName}
								onFocus={handleFocus}
								onBlur={handleBlur}
								onKeyDown={handleKeyDown}
								{...(testAttrProps as Record<string, string>)}
								{...(restInputProps as Record<string, unknown>)}
							/>
							{browseButton}
						</div>
						{(inlineSuggestions || dropdownOpen) && (
							<AutocompleteList
								aria-label="Folders"
								onMouseDown={(event) => event.preventDefault()}
								className={cn(
									inlineSuggestions
										? "mt-1"
										: "absolute right-0 left-0 top-full z-40 mt-1 rounded-[6px] border-menu-line bg-float shadow-float",
								)}
								data-folder-suggestions=""
							>
								{(suggestion: { name: string; path: string }) => (
									<AutocompleteItem
										key={suggestion.path}
										value={suggestion}
										onClick={() => complete(suggestion.path)}
										data-folder={suggestion.name}
									>
										{suggestion.name}/
									</AutocompleteItem>
								)}
							</AutocompleteList>
						)}
					</Autocomplete>
				) : (
					<div className="flex items-center gap-1.5">
						<Input
							ref={inputRef}
							id={inputId}
							value={value}
							placeholder={placeholder}
							disabled={disabled}
							autoFocus={autoFocus}
							spellCheck={false}
							autoComplete="off"
							aria-invalid={invalid ? true : undefined}
							className={sharedInputClassName}
							onValueChange={(next) => {
								onChange(next);
								setNativeError(undefined);
							}}
							onFocus={handleFocus}
							onBlur={handleBlur}
							onKeyDown={handleKeyDown}
							{...(testAttrProps as Record<string, string>)}
							{...(restInputProps as Record<string, unknown>)}
						/>
						{browseButton}
					</div>
				)}
			</div>

			{nativeError && !pickerOpen && (
				<p className="mt-1 text-[12px] text-red" role="alert" data-folder-browse-error="">
					{nativeError}
				</p>
			)}

			{listFolders && (
				<FolderPickerDialog
					open={pickerOpen}
					nodeName={nodeName}
					home={home}
					initialPath={pickerInitialPath}
					title={browseTitle}
					confirmLabel={browseConfirmLabel}
					notice={nativeError}
					listFolders={listFolders}
					quickRoots={quickRoots}
					onSelect={handleDialogSelect}
					onCancel={() => setPickerOpen(false)}
				/>
			)}
		</div>
	);
}
