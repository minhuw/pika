export interface PointerSample {
	x: number;
	y: number;
	t: number;
}

export interface TargetPaneRect {
	left: number;
	top: number;
	bottom: number;
	width: number;
}

export const SAFE_TRIANGLE_MAX_SAMPLES = 14;
export const SAFE_TRIANGLE_WINDOW_MS = 160;
export const SAFE_TRIANGLE_LOOKBACK_MS = 80;
export const SAFE_TRIANGLE_AIM_DWELL_MS = 320;
export const SAFE_TRIANGLE_SCAN_DWELL_MS = 40;

/**
 * Records a pointer trajectory sample, pruning old entries so 120Hz trackpads keep a smooth ~160ms window.
 */
export function pushPointerSample(samples: PointerSample[], x: number, y: number, t: number): void {
	samples.push({ x, y, t });
	while (
		samples.length > SAFE_TRIANGLE_MAX_SAMPLES ||
		(samples.length > 2 && t - samples[0]!.t > SAFE_TRIANGLE_WINDOW_MS)
	) {
		samples.shift();
	}
}

/**
 * 120Hz-aware Ben Kamens Safe-Triangle (Menu-Aim) detector.
 * Returns true when the pointer is gliding diagonally from the left model list toward the right pane,
 * so intermediate rows crossed during diagonal travel do not hijack the previewed model.
 */
export function isPointerAimingAtRightPane(samples: readonly PointerSample[], rect: TargetPaneRect | null | undefined): boolean {
	if (!rect || rect.width <= 0 || samples.length < 2) return false;
	const cur = samples[samples.length - 1]!;
	let prev = samples[0]!;
	for (let i = samples.length - 2; i >= 0; i--) {
		prev = samples[i]!;
		if (cur.t - prev.t >= SAFE_TRIANGLE_LOOKBACK_MS) break;
	}
	const dx = cur.x - prev.x;
	const dy = cur.y - prev.y;

	// Only protect when pointer is actually traveling rightward toward the right pane.
	if (dx <= 1.5 || cur.x >= rect.left) return false;

	const upperY = rect.top - 28;
	const lowerY = rect.bottom + 28;
	const distX = Math.max(1, rect.left - prev.x);
	const minSlope = (upperY - prev.y) / distX;
	const maxSlope = (lowerY - prev.y) / distX;
	const curSlope = dy / dx;
	return curSlope >= minSlope && curSlope <= maxSlope;
}
