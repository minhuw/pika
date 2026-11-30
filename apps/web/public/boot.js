// The theme before first paint: the stored choice, else the system's. A file, not an inline script, so the
// Content-Security-Policy that comes with nodes (`script-src 'self'`) lets it run. Mirrors `src/lib/theme.ts`.
(function () {
	try {
		var sMeta = document.querySelector('meta[name="pika-storage-base"]');
		var bMeta = document.querySelector('meta[name="pika-base"]');
		var sRaw = sMeta ? sMeta.getAttribute("content") : "";
		var raw = sRaw && sRaw.trim() ? sRaw : (bMeta ? bMeta.getAttribute("content") : "");
		var trimmed = (raw || "").trim();
		var base = "/";
		if (trimmed) {
			var withLead = trimmed.charAt(0) === "/" ? trimmed : "/" + trimmed;
			var stripped = withLead.replace(/\/+$/, "");
			base = stripped === "" ? "/" : stripped;
		}
		var key = base === "/" ? "pika-theme" : base + ":pika-theme";
		var t = localStorage.getItem(key);
		if (t !== "light" && t !== "dark") t = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
		document.documentElement.dataset.theme = t;
	} catch (e) {}
})();
