import { Agentation, type Annotation } from "agentation";

async function syncFeedback(payload: {
	event: "submit" | "change" | "clear";
	output?: string;
	annotations?: Annotation[];
	annotation?: Annotation;
}) {
	try {
		await fetch("/__agentation", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				...payload,
				url: window.location.href,
				route: `${window.location.pathname}${window.location.search}`,
				theme: document.documentElement.dataset.theme ?? "light",
				at: new Date().toISOString(),
			}),
		});
	} catch {
		// Dev middleware is optional (e.g. static file preview); localStorage & clipboard still work.
	}
}

export default function DevAgentation() {
	if (typeof window !== "undefined" && window.location.pathname === "/__design") {
		return null;
	}
	const endpoint = import.meta.env.VITE_AGENTATION_ENDPOINT as string | undefined;
	return (
		<Agentation
			appName="pika"
			{...(endpoint ? { endpoint } : {})}
			onAnnotationAdd={(annotation) => void syncFeedback({ event: "change", annotation })}
			onAnnotationUpdate={(annotation) => void syncFeedback({ event: "change", annotation })}
			onAnnotationDelete={(annotation) => void syncFeedback({ event: "change", annotation: { ...annotation, status: "dismissed" } })}
			onAnnotationsClear={() => void syncFeedback({ event: "clear", annotations: [] })}
			onSubmit={async (output, annotations) => {
				await syncFeedback({ event: "submit", output, annotations });
			}}
		/>
	);
}
