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
		<p role="alert" className={cn("text-ui text-red", className)} {...props}>
			{children}
		</p>
	);
}

export interface FieldProps {
	label: ReactNode;
	htmlFor?: string;
	labelClassName?: string;
	className?: string;
	hint?: ReactNode;
	error?: string;
	required?: boolean;
	children: ReactNode;
}

export type FormFieldProps = FieldProps;

export function Field({ label, htmlFor, labelClassName, className, hint, error, required, children }: FieldProps) {
	return (
		<div data-slot="field" className={cn("space-y-1", className)}>
			<label htmlFor={htmlFor} className={cn("block text-ui font-medium text-muted", labelClassName)}>
				{label}
				{required && (
					<span aria-hidden="true" className="ml-0.5 text-red">
						*
					</span>
				)}
			</label>
			{children}
			{error ? <FormError>{error}</FormError> : hint ? <p className="text-meta text-subtle">{hint}</p> : null}
		</div>
	);
}

export { Field as FormField };
