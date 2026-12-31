import { CircleAlert, TriangleAlert } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { Pressable } from "../../../components/ui/pressable";

/** A problem of the document. The Typst engine and the running web page both report these. */
export interface Problem {
	severity: "error" | "warning";
	message: string;
	hints: readonly string[];
	place?: { path: string; start: number; end: number };
}

/** The list under the source or preview. Closed until the owner opens it, except when the engine fails. */
export function Problems({
	id,
	problems,
	failure,
	lineOf,
	onShow,
	onFix,
	onRetry,
}: {
	id?: string | undefined;
	problems: readonly Problem[];
	failure?: string | undefined;
	lineOf: (problem: Problem) => string | undefined;
	onShow: (problem: Problem) => void;
	onFix?: ((problems: readonly Problem[]) => void) | undefined;
	onRetry: () => void;
}) {
	if (failure) {
		return (
			<div
				id={id}
				role="alert"
				className="flex shrink-0 items-center gap-2 border-t border-line py-2 pr-2 pl-3 text-ui text-red max-sm:flex-wrap"
				data-problem-failure=""
			>
				<CircleAlert {...uiIcon(14)} className="shrink-0 text-red-glyph" />
				<span className="min-w-0 flex-1 break-words">{failure}</span>
				<Button size="sm" variant="outline" className="max-sm:h-11" onClick={onRetry}>
					Try again
				</Button>
			</div>
		);
	}
	if (problems.length === 0) return null;
	const errors = problems.filter((problem) => problem.severity === "error");
	return (
		<section
			id={id}
			aria-label="Problems"
			className="flex max-h-[35%] shrink-0 flex-col border-t border-line bg-page max-sm:max-h-[45%]"
			data-problems=""
		>
			{errors.length > 1 && onFix && (
				<div className="flex h-11 shrink-0 items-center pr-2 pl-3 text-ui text-muted">
					<span className="flex-1 tnum">{errors.length} errors</span>
					<Button size="sm" variant="outline" className="max-sm:h-11" onClick={() => onFix(errors)}>
						Fix all with agent
					</Button>
				</div>
			)}
			<ul className={cn("min-h-0 overflow-y-auto pb-1", !(errors.length > 1 && onFix) && "pt-1")}>
				{problems.map((problem, index) => {
					const Icon = problem.severity === "error" ? CircleAlert : TriangleAlert;
					const where = lineOf(problem);
					return (
						<li key={index} className="group relative flex items-start gap-2 py-0.5 pr-2 pl-3 hover:bg-hover max-sm:flex-wrap max-sm:py-1">
							<Icon
								{...uiIcon(14)}
								className={cn("mt-1.5 shrink-0 max-sm:mt-3", problem.severity === "error" ? "text-red-glyph" : "text-yellow-glyph")}
							/>
							<Pressable
								className="min-w-0 flex-1 rounded-xs py-[3px] text-left text-ui text-ink focus-visible:-outline-offset-2 max-sm:min-h-11 max-sm:min-w-[180px] max-sm:py-2"
								onClick={() => onShow(problem)}
							>
								<span className="break-words">{problem.message}</span>
								{where && <span className="ml-2 text-meta whitespace-nowrap text-subtle tnum">{where}</span>}
								{problem.hints.map((hint) => (
									<span key={hint} className="block text-meta text-muted">
										{hint}
									</span>
								))}
							</Pressable>
							{problem.severity === "error" && onFix && (
								// Beside "Fix all", the same button on every row would be louder than the errors. Hidden, it takes no room from them.
								<Button
									size="sm"
									variant="outline"
									className={cn(
										"focus-visible:-outline-offset-2 max-sm:h-11",
										errors.length > 1 &&
											"absolute top-0.5 right-2 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-sm:hidden",
									)}
									onClick={() => onFix([problem])}
								>
									Fix with agent
								</Button>
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
