/**
 * Canonical hidden file-picker primitive: a forwarded-ref `<input type="file">`.
 * Feature files drive a picker through a ref (`ref.current?.click()`) or `hidden` styling,
 * so this component is a thin semantic wrapper that always renders `type="file"`.
 */
import { forwardRef, type ComponentPropsWithoutRef, type Ref } from "react";
import { cn } from "./utils";

export interface FileInputProps extends Omit<ComponentPropsWithoutRef<"input">, "type"> {
	ref?: Ref<HTMLInputElement>;
}

const FileInput = forwardRef<HTMLInputElement, FileInputProps>(function FileInput({ className, ...props }, ref) {
	return <input ref={ref} data-slot="file-input" type="file" className={cn(className)} {...props} />;
});

export { FileInput };
