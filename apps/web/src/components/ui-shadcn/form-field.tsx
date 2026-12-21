import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "./utils";

/** Extracts the first displayable message from a field's TanStack Form / Standard Schema error array. */
export function firstFieldError(errors: readonly unknown[] | undefined): string | undefined {
	if (!errors) return undefined;
	for (const err of errors) {
		if (typeof err === "string") {
			const trimmed = err.trim();
			if (trimmed) return trimmed;
		} else if (typeof err === "object" && err !== null && "message" in err && typeof err.message === "string") {
			const trimmed = err.message.trim();
			if (trimmed) return trimmed;
		}
	}
	return undefined;
}

/**
 * Extracts the first displayable message from form-level TanStack Form errors
 * (including Standard Schema field-keyed issue maps) and optional per-field metadata.
 */
export function firstFormError(
	errors: readonly unknown[] | undefined,
	fieldMeta?: Readonly<Record<string, { errors?: readonly unknown[] } | undefined>>,
): string | undefined {
	if (errors) {
		for (const err of errors) {
			const direct = firstFieldError([err]);
			if (direct) return direct;
			if (typeof err === "object" && err !== null) {
				for (const entry of Object.values(err as Record<string, unknown>)) {
					const nested = Array.isArray(entry) ? firstFieldError(entry) : firstFieldError([entry]);
					if (nested) return nested;
				}
			}
		}
	}
	if (fieldMeta) {
		for (const meta of Object.values(fieldMeta)) {
			const err = firstFieldError(meta?.errors);
			if (err) return err;
		}
	}
	return undefined;
}

export interface FormErrorProps extends ComponentPropsWithoutRef<"p"> {
	children?: ReactNode;
}

export function FormError({ className, children, ...props }: FormErrorProps) {
	if (!children) return null;
	return (
		<p role="alert" className={cn("text-[12px] text-red", className)} {...props}>
			{children}
		</p>
	);
}

export interface FormFieldProps {
	label: ReactNode;
	htmlFor?: string;
	labelClassName?: string;
	className?: string;
	hint?: ReactNode;
	error?: string;
	children: ReactNode;
}

export function FormField({ label, htmlFor, labelClassName, className, hint, error, children }: FormFieldProps) {
	return (
		<div className={cn("space-y-1", className)}>
			<label htmlFor={htmlFor} className={cn("block text-[12px] text-muted", labelClassName)}>
				{label}
			</label>
			{children}
			{error ? <FormError>{error}</FormError> : hint ? <p className="text-[11px] text-subtle">{hint}</p> : null}
		</div>
	);
}
