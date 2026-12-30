import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** The text sizes named in `styles.css`; without this, `text-ui` would count as a colour and drop `text-ink`. */
const twMerge = extendTailwindMerge({
	extend: {
		classGroups: {
			"font-size": [{ text: ["meta", "ui", "talk", "section", "read", "kpi", "heading", "title"] }],
		},
	},
});

/** Single class-joining helper for the web app: later Tailwind utilities win over earlier ones of the same kind. */
export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs));
}
