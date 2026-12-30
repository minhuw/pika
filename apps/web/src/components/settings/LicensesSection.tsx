/**
 * The licenses of what pika ships and did not write. Every text file in the two directories below is listed by itself,
 * so a new font or engine only has to put its license there. The texts are part of the build and load when opened,
 * which works the same on the web and in the desktop app.
 */
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogTitle } from "../ui/dialog";
import { Row, RowList } from "../ui/section";

const FILES = {
	...import.meta.glob<string>("../../../public/licenses/*.txt", { query: "?raw", import: "default" }),
	...import.meta.glob<string>("../../assets/fonts/LICENSE-*.txt", { query: "?raw", import: "default" }),
};

export interface LicenseFile {
	name: string;
	load: () => Promise<string>;
}

/** "typst-fonts.txt" is shown as "Typst fonts", "LICENSE-GoogleSansCode.txt" as "Google Sans Code". */
export function licenseName(path: string): string {
	const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.txt$/, "");
	const words = base.startsWith("LICENSE-") ? base.slice(8).replace(/(?<=[a-z])(?=[A-Z])/g, " ") : base.replace(/[-_]+/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

export const LICENSE_FILES: readonly LicenseFile[] = Object.entries(FILES)
	.map(([path, load]) => ({ name: licenseName(path), load }))
	.sort((a, b) => a.name.localeCompare(b.name, "en"));

type Shown = { file: LicenseFile; text?: string; error?: string };

export function LicensesSection() {
	const [open, setOpen] = useState(false);
	const [shown, setShown] = useState<Shown | null>(null);
	const show = (file: LicenseFile) => {
		setShown({ file });
		const settle = (result: Omit<Shown, "file">) => setShown((now) => (now?.file === file ? { file, ...result } : now));
		file.load().then(
			(text) => settle({ text }),
			(error: unknown) => settle({ error: error instanceof Error ? error.message : String(error) }),
		);
	};
	return (
		<section aria-label="Third-party licenses" className="border-t border-line">
			<RowList>
				<Row
					title="Third-party licenses"
					description="Licenses of the fonts and components included in pika."
					right={
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								setShown(null);
								setOpen(true);
							}}
							data-settings-licenses=""
						>
							Show
						</Button>
					}
				/>
			</RowList>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="flex max-h-[80vh] max-w-[720px] flex-col rounded-md p-4">
					<div className="flex min-h-7 items-center gap-2">
						{shown && (
							<Button
								type="button"
								variant="ghost"
								aria-label="All licenses"
								onClick={() => setShown(null)}
								className="px-1.5"
								data-license-back=""
							>
								<ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
							</Button>
						)}
						<DialogTitle className="text-read">{shown ? shown.file.name : "Third-party licenses"}</DialogTitle>
					</div>
					{!shown ? (
						<ul className="mt-2 min-h-0 overflow-y-auto">
							{LICENSE_FILES.map((file) => (
								<li key={file.name}>
									<Button
										type="button"
										variant="ghost"
										onClick={() => show(file)}
										className="w-full justify-start text-ui"
										data-license-file={file.name}
									>
										{file.name}
									</Button>
								</li>
							))}
						</ul>
					) : shown.error !== undefined ? (
						<p role="alert" className="mt-2 text-talk text-red">
							The text could not be loaded: {shown.error}
						</p>
					) : shown.text === undefined ? (
						<p role="status" className="mt-2 text-talk text-muted">
							Loading…
						</p>
					) : (
						// biome-ignore lint/a11y/noNoninteractiveTabindex: a long text that scrolls has to be reachable with the keyboard
						<pre
							tabIndex={0}
							className="mt-2 min-h-0 overflow-y-auto font-mono text-meta break-words whitespace-pre-wrap text-ink"
							data-license-text=""
						>
							{shown.text}
						</pre>
					)}
					<DialogFooter className="mt-4">
						<DialogClose render={<Button type="button" variant="outline" />}>Close</DialogClose>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
