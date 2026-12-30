import { Link as OwnerLink } from "react-router";
import { PikaLink as Link } from "../components/PikaLink";
import { buttonVariants, cn, PAGE_COLUMN } from "../components/ui";
import { useApi } from "../lib/api";
import { inGuestView, setGuestView } from "../lib/guestView";

export function NotFoundPage({ what = "page" }: { what?: string }) {
	// The owner, looking at a session as a guest, came from a session that exists: a guest misses it because it isn't
	// published. The note is the owner's alone; visitors get the plain page.
	const ownerNote = useApi().publicView && what === "session" && inGuestView();
	return (
		<div className={cn(PAGE_COLUMN, "pt-8")} data-state="not-found">
			<h1 className="text-title font-semibold">This {what} doesn’t exist</h1>
			<p className="mt-2 text-talk text-muted">
				<span className="tnum">404.</span> It may not have been uploaded yet, or the link is wrong.
			</p>
			{ownerNote && (
				<p
					className="mt-4 max-w-[60ch] rounded-r-sm border-l-2 border-accent bg-accent-soft/50 py-1.5 pr-3 pl-3 text-talk"
					data-guest-note=""
				>
					Guest view: visitors get this page because this session’s project isn’t published. Publish it in{" "}
					<OwnerLink
						to="/settings"
						onClick={() => setGuestView(false)}
						className="font-medium text-accent underline decoration-accent/40 underline-offset-[3px] hover:decoration-accent"
					>
						Settings
					</OwnerLink>{" "}
					to share it.
				</p>
			)}
			<Link to="/" className={cn(buttonVariants({ variant: "secondary" }), "mt-6")}>
				Back to sessions
			</Link>
		</div>
	);
}
