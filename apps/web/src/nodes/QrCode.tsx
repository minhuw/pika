import { useMemo } from "react";
import { encodeQrMatrix } from "./contract";

export interface QrCodeProps {
	value: string;
	label?: string;
	quietModules?: number;
	className?: string;
}

/**
 * Crisp ISO/IEC 18004 SVG QR renderer backed by `@pika/protocol`'s zero-dependency encoder.
 * Always renders dark modules on a white quiet zone for reliable scanning in both light and dark themes.
 */
export function QrCode({ value, label = "Pairing QR code", quietModules = 4, className }: QrCodeProps) {
	const svg = useMemo(() => {
		try {
			const matrix = encodeQrMatrix(value);
			const total = matrix.size + quietModules * 2;
			const parts: string[] = [];
			for (let r = 0; r < matrix.size; r++) {
				for (let c = 0; c < matrix.size; c++) {
					if (matrix.modules[r * matrix.size + c] === 1) {
						parts.push(`M${c + quietModules},${r + quietModules}h1v1h-1z`);
					}
				}
			}
			return { total, path: parts.join("") };
		} catch {
			return null;
		}
	}, [value, quietModules]);

	if (!svg) {
		return (
			<div className="flex h-[160px] w-[160px] items-center justify-center rounded-sm border border-line bg-soft text-meta text-muted">
				QR unavailable
			</div>
		);
	}

	return (
		<div className={className ?? "inline-flex shrink-0 rounded-sm border border-line bg-[#ffffff] p-2"} data-pair-qr="">
			<svg
				role="img"
				aria-label={label}
				viewBox={`0 0 ${svg.total} ${svg.total}`}
				shapeRendering="crispEdges"
				className="h-[156px] w-[156px] block"
			>
				<rect width={svg.total} height={svg.total} fill="#ffffff" />
				<path d={svg.path} fill="#111110" />
			</svg>
		</div>
	);
}
