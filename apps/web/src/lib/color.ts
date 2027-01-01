/**
 * A colour at a share of its strength, mixed toward transparency. Used where a fill, bar or mark used to step back
 * with opacity; colour keeps the token and the contrast while the mark takes the tint of what is behind it.
 */
export function withAlpha(color: string, percent: number): string {
	const clamped = Math.max(0, Math.min(100, percent));
	if (clamped >= 100) return color;
	return `color-mix(in srgb, ${color} ${Number(clamped.toFixed(2))}%, transparent)`;
}
