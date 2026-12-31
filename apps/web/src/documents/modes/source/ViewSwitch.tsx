import { Code, Columns2, File, type LucideIcon } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { SegmentedControl, SegmentedControlItem } from "../../../components/ui/segmented-control";
import { tip } from "../../../nodes/chrome/Tooltips";
import { type SplitView, VIEWS } from "./Split";

/** As in text documents. */
const ICONS: Record<SplitView, LucideIcon> = { source: Code, split: Columns2, preview: File };

/** Always icon-only, so the top bar stays one compact row beside a docked agent. */
export function ViewSwitch({ view, onChange }: { view: SplitView; onChange: (view: SplitView) => void }) {
	return (
		<SegmentedControl label="View" value={view} onChange={onChange} size="sm" variant="quiet">
			{VIEWS.map((item) => {
				const Icon = ICONS[item.id];
				return (
					<SegmentedControlItem key={item.id} value={item.id} icon aria-label={item.label} {...tip(item.label)}>
						<Icon {...uiIcon(14)} />
					</SegmentedControlItem>
				);
			})}
		</SegmentedControl>
	);
}
