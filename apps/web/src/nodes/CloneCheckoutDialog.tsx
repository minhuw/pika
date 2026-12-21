import { useForm, useSelector } from "@tanstack/react-form";
import { useId, useMemo, useRef, useState } from "react";
import * as v from "valibot";
import { Segmented } from "../components/ui";
import { Button } from "../components/ui-shadcn/button";
import { Checkbox } from "../components/ui-shadcn/checkbox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../components/ui-shadcn/dialog";
import { FormField, firstFieldError, firstFormError } from "../components/ui-shadcn/form-field";
import { Input } from "../components/ui-shadcn/input";
import { FolderPathField, type FolderQuickRoot, formatDisplayPath } from "./chrome/FolderPathField";
import { isCloneUrl, type Requests } from "./contract";
import { expandHome } from "./files";

export interface CloneCheckoutDialogProps {
	nodeName: string;
	home: string;
	defaultDir?: string;
	listFolders?: (dir: string) => Promise<string[]>;
	quickRoots?: readonly FolderQuickRoot[];
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	onClone: (params: Requests["checkout.clone"]) => Promise<void>;
	onCreate: (params: Requests["checkout.create"]) => Promise<void>;
	onCancel: () => void;
}

const MODES = [
	["clone", "Clone Repository"],
	["create", "Create Folder"],
] as const;

type Mode = (typeof MODES)[number][0];

interface CloneCheckoutFormValues {
	mode: Mode;
	url: string;
	targetPath: string;
	branch: string;
	name: string;
	initGit: boolean;
}

function createCloneCheckoutSchema(home: string) {
	return v.pipe(
		v.object({
			mode: v.picklist(["clone", "create"]),
			url: v.string(),
			targetPath: v.pipe(
				v.string(),
				v.check((val) => {
					const expanded = expandHome(val.trim(), home);
					return Boolean(expanded && expanded !== "/");
				}, "Target path must be an absolute directory path (or start with ~)."),
			),
			branch: v.string(),
			name: v.string(),
			initGit: v.boolean(),
		}),
		v.forward(
			v.partialCheck(
				[["mode"], ["url"]],
				(input) => input.mode !== "clone" || isCloneUrl(input.url.trim()),
				"Invalid clone URL. Use https://, ssh://, or SCP-style host:path without embedded credentials, leading '-', file://, or ext::.",
			),
			["url"],
		),
		v.forward(
			v.partialCheck(
				[["mode"], ["branch"]],
				(input) => input.mode !== "clone" || !input.branch.trim().startsWith("-"),
				"Branch name cannot start with '-'.",
			),
			["branch"],
		),
	);
}

/**
 * Extract a safe repository folder name from a valid clone URL (`https://`, `ssh://`, or SCP-style).
 * Returns `undefined` for invalid URLs or unsafe segment names (`.`, `..`, leading `-`, separators, control chars).
 */
export function repoNameFromUrl(rawUrl: string): string | undefined {
	const trimmed = rawUrl.trim();
	if (!trimmed || !isCloneUrl(trimmed)) return undefined;
	const lower = trimmed.toLowerCase();
	let pathPart = "";
	if (lower.startsWith("https://") || lower.startsWith("ssh://")) {
		try {
			pathPart = new URL(trimmed).pathname;
		} catch {
			return undefined;
		}
	} else {
		const colon = trimmed.indexOf(":");
		if (colon < 0) return undefined;
		pathPart = trimmed.slice(colon + 1);
	}
	const clean = pathPart.replace(/\/+$/, "");
	if (!clean) return undefined;
	const segment = clean.slice(clean.lastIndexOf("/") + 1).replace(/\.git$/i, "");
	if (
		!segment ||
		segment === "." ||
		segment === ".." ||
		segment.startsWith("-") ||
		segment.length > 128 ||
		/[/\\:\s\u0000-\u001f\u007f]/.test(segment)
	) {
		return undefined;
	}
	return segment;
}

function joinDisplayPath(parent: string, child: string): string {
	const cleanParent = parent === "/" ? "" : parent.replace(/\/+$/, "");
	return `${cleanParent}/${child}`;
}

function initialTargetBase(defaultDir: string | undefined, home: string): string {
	if (defaultDir?.trim()) return formatDisplayPath(defaultDir, home) || defaultDir.trim();
	return home && home !== "/" ? "~/code" : "/";
}

/**
 * RFC-004 §3.3.3 hardened Clone / Create Repository dialog (`checkout.clone` & `checkout.create`).
 * Validates clone URLs against `isCloneUrl` (rejects embedded userinfo, leading `-`, `ext::`, `file://`).
 */
export function CloneCheckoutDialog({
	nodeName,
	home,
	defaultDir,
	listFolders,
	quickRoots,
	onPickNative,
	onClone,
	onCreate,
	onCancel,
}: CloneCheckoutDialogProps) {
	const initialBase = initialTargetBase(defaultDir, home);
	const [submitError, setSubmitError] = useState<string | null>(null);

	// Track whether the user manually typed Target path so URL changes never overwrite manual edits.
	const baseParentRef = useRef(initialBase);
	const manualPathEditRef = useRef(false);

	const urlId = useId();
	const pathId = useId();
	const branchId = useId();
	const nameId = useId();
	const initGitId = useId();

	const schema = useMemo(() => createCloneCheckoutSchema(home), [home]);
	const defaultValues = useMemo<CloneCheckoutFormValues>(
		() => ({
			mode: "clone",
			url: "",
			targetPath: initialBase,
			branch: "",
			name: "",
			initGit: true,
		}),
		[initialBase],
	);

	const form = useForm({
		defaultValues,
		validators: { onSubmit: schema },
		listeners: {
			onChange: () => {
				setSubmitError(null);
			},
		},
		onSubmitInvalid: () => {
			setSubmitError(null);
		},
		onSubmit: async ({ value }) => {
			setSubmitError(null);
			const expanded = expandHome(value.targetPath.trim(), home);
			if (!expanded || expanded === "/") return;
			const cleanPath = expanded.replace(/\/+$/, "");
			try {
				if (value.mode === "clone") {
					const cleanBranch = value.branch.trim();
					await onClone({
						url: value.url.trim(),
						targetPath: cleanPath,
						...(cleanBranch ? { branch: cleanBranch } : {}),
					});
					return;
				}
				const cleanName = value.name.trim();
				await onCreate({
					targetPath: cleanPath,
					...(cleanName ? { name: cleanName } : {}),
					initGit: value.initGit,
				});
			} catch (cause) {
				setSubmitError(cause instanceof Error ? cause.message : String(cause));
			}
		},
	});

	const mode = useSelector(form.store, (s) => s.values.mode);
	const busy = useSelector(form.store, (s) => s.isSubmitting);
	const validationError = useSelector(form.store, (s) => firstFormError(s.errors, s.fieldMeta));
	const error = submitError ?? validationError;

	const clearFieldSubmitErrors = () => {
		form.setErrorMap({ onSubmit: undefined });
		for (const fieldName of ["url", "targetPath", "branch", "name"] as const) {
			const meta = form.getFieldMeta(fieldName);
			if (meta?.errorMap?.onSubmit !== undefined) {
				form.setFieldMeta(fieldName, (prev) => ({
					...prev,
					errorMap: { ...prev.errorMap, onSubmit: undefined },
				}));
			}
		}
	};

	const handleUrlChange = (nextUrl: string) => {
		form.setFieldValue("url", nextUrl);
		const currentTargetPath = form.getFieldValue("targetPath");
		const canAutoDerive = !manualPathEditRef.current || (currentTargetPath.length > 1 && currentTargetPath.endsWith("/"));
		if (!canAutoDerive) return;
		if (currentTargetPath.length > 1 && currentTargetPath.endsWith("/")) {
			const trimmedBase = currentTargetPath.replace(/\/+$/, "");
			if (!trimmedBase) return;
			baseParentRef.current = trimmedBase;
		}
		const repo = repoNameFromUrl(nextUrl);
		if (repo) {
			manualPathEditRef.current = false;
			form.setFieldValue("targetPath", joinDisplayPath(baseParentRef.current, repo));
		} else if (!manualPathEditRef.current) {
			form.setFieldValue("targetPath", baseParentRef.current);
		}
	};

	const handleTargetPathChange = (nextPath: string) => {
		manualPathEditRef.current = true;
		form.setFieldValue("targetPath", nextPath);
	};

	const handleBrowseSelect = (selectedAbsPath: string) => {
		const pickedDisplay = formatDisplayPath(selectedAbsPath, home) || selectedAbsPath;
		setSubmitError(null);
		if (form.getFieldValue("mode") === "clone") {
			const repo = repoNameFromUrl(form.getFieldValue("url"));
			if (repo) {
				const alreadyHasRepo = pickedDisplay === repo || pickedDisplay.endsWith(`/${repo}`);
				if (alreadyHasRepo) {
					manualPathEditRef.current = true;
					form.setFieldValue("targetPath", pickedDisplay);
				} else {
					baseParentRef.current = pickedDisplay;
					manualPathEditRef.current = false;
					form.setFieldValue("targetPath", joinDisplayPath(pickedDisplay, repo));
				}
				return;
			}
			baseParentRef.current = pickedDisplay;
			manualPathEditRef.current = false;
			form.setFieldValue("targetPath", pickedDisplay);
			return;
		}
		baseParentRef.current = pickedDisplay;
		manualPathEditRef.current = true;
		form.setFieldValue("targetPath", pickedDisplay);
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
			<DialogContent className="max-w-[480px]" data-clone-checkout-dialog="">
				<DialogTitle>{mode === "clone" ? `Clone a repository on ${nodeName}` : `Create a folder on ${nodeName}`}</DialogTitle>
				<DialogDescription>
					{mode === "clone" ? `Clone a git repository directly onto ${nodeName}.` : `Create a new project folder on ${nodeName}.`}
				</DialogDescription>
				<div className="mt-3">
					<Segmented
						label="Repository creation mode"
						value={mode}
						options={MODES}
						onChange={(next) => {
							form.setFieldValue("mode", next);
							setSubmitError(null);
							clearFieldSubmitErrors();
						}}
					/>
				</div>
				<form
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
					className="mt-3 space-y-3"
				>
					{mode === "clone" && (
						<form.Field name="url">
							{(field) => (
								<FormField label="Repository URL" htmlFor={urlId} labelClassName="font-medium">
									<Input
										id={urlId}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(e) => handleUrlChange(e.target.value)}
										placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
										disabled={busy}
										autoFocus
										aria-invalid={Boolean(firstFieldError(field.state.meta.errors)) || undefined}
										className="font-mono text-[12px]"
										data-clone-url=""
									/>
								</FormField>
							)}
						</form.Field>
					)}
					<form.Field name="targetPath">
						{(field) => (
							<FormField label="Target path" htmlFor={pathId} labelClassName="font-medium">
								<FolderPathField
									id={pathId}
									value={field.state.value}
									onChange={handleTargetPathChange}
									onBrowseSelect={handleBrowseSelect}
									home={home}
									nodeName={nodeName}
									{...(listFolders ? { listFolders } : {})}
									{...(quickRoots ? { quickRoots } : {})}
									{...(onPickNative ? { onPickNative } : {})}
									placeholder={mode === "clone" ? "~/code/my-project" : "~/code/new-project"}
									disabled={busy}
									invalid={Boolean(firstFieldError(field.state.meta.errors) || error)}
									browseTitle={mode === "clone" ? `Choose parent folder on ${nodeName}` : `Choose folder on ${nodeName}`}
									browseConfirmLabel="Select Folder"
									inputProps={{ "data-clone-target-path": "", onBlur: field.handleBlur }}
								/>
							</FormField>
						)}
					</form.Field>
					{mode === "clone" ? (
						<form.Field name="branch">
							{(field) => (
								<FormField
									label={
										<>
											Branch <span className="font-normal text-subtle">(optional)</span>
										</>
									}
									htmlFor={branchId}
									labelClassName="font-medium"
								>
									<Input
										id={branchId}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(e) => field.handleChange(e.target.value)}
										placeholder="main"
										disabled={busy}
										aria-invalid={Boolean(firstFieldError(field.state.meta.errors)) || undefined}
										className="font-mono text-[12px]"
										data-clone-branch=""
									/>
								</FormField>
							)}
						</form.Field>
					) : (
						<>
							<form.Field name="name">
								{(field) => (
									<FormField
										label={
											<>
												Display name <span className="font-normal text-subtle">(optional)</span>
											</>
										}
										htmlFor={nameId}
										labelClassName="font-medium"
									>
										<Input
											id={nameId}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(e) => field.handleChange(e.target.value)}
											placeholder="My Project"
											disabled={busy}
											data-create-name=""
										/>
									</FormField>
								)}
							</form.Field>
							<form.Field name="initGit">
								{(field) => (
									<label htmlFor={initGitId} className="flex w-fit cursor-pointer items-center gap-2 text-[13px] text-ink">
										<Checkbox
											id={initGitId}
											checked={field.state.value}
											onCheckedChange={(checked) => field.handleChange(checked)}
											disabled={busy}
											data-create-init-git=""
										/>
										<span>
											Initialize git repository (<code className="code-chip">git init</code>)
										</span>
									</label>
								)}
							</form.Field>
						</>
					)}
					{error && (
						<p role="alert" className="text-[13px] text-red" data-clone-error="">
							{error}
						</p>
					)}
					<DialogFooter>
						<DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>Cancel</DialogClose>
						<Button type="submit" disabled={busy} data-clone-submit="">
							{busy ? (mode === "clone" ? "Cloning…" : "Creating…") : mode === "clone" ? "Clone" : "Create"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
