const FORBIDDEN_HOST_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".localdomain",
	".arpa",
	".lan",
	".intranet",
	".corp",
	".home",
];

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_DOTTED_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]+)$/i;

export type OriginValidationResult =
	| { ok: true; url: URL; origin: string }
	| { ok: false; reason: string };

/**
 * Validates an outbound cloud origin/URL strictly:
 * - `https://` only
 * - zero credentials (`username`/`password`)
 * - default HTTPS port only (rejects explicit non-443 ports)
 * - rejects IPv4/IPv6 literals, loopback, `.local`/`.internal`/single-label hosts, and control characters
 */
export function validateCloudHttpsOrigin(rawUrl: string): OriginValidationResult {
	if (typeof rawUrl !== "string" || rawUrl.length === 0) {
		return { ok: false, reason: "empty_url" };
	}
	if (/[\x00-\x20\x7f-\x9f]/.test(rawUrl)) {
		return { ok: false, reason: "control_or_whitespace_in_url" };
	}

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, reason: "invalid_url" };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, reason: "non_https_scheme" };
	}
	if (parsed.username !== "" || parsed.password !== "") {
		return { ok: false, reason: "credentials_not_allowed" };
	}
	// WHATWG URL strips `:443` for `https:`, so any remaining non-empty port is non-default/unsafe.
	if (parsed.port !== "" && parsed.port !== "443") {
		return { ok: false, reason: "non_default_port" };
	}

	const host = parsed.hostname.toLowerCase();
	if (!host) {
		return { ok: false, reason: "missing_host" };
	}
	if (host.startsWith("[") || host.includes(":")) {
		return { ok: false, reason: "ipv6_literal_forbidden" };
	}
	if (host.endsWith(".")) {
		return { ok: false, reason: "trailing_dot_forbidden" };
	}
	if (host === "localhost" || FORBIDDEN_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
		return { ok: false, reason: "private_or_reserved_host" };
	}
	if (IPV4_DOTTED_RE.test(host)) {
		return { ok: false, reason: "ipv4_literal_forbidden" };
	}

	const labels = host.split(".");
	if (labels.length < 2) {
		return { ok: false, reason: "single_label_host_forbidden" };
	}
	if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) {
		return { ok: false, reason: "numeric_ip_literal_forbidden" };
	}
	for (const label of labels) {
		if (!DNS_LABEL_RE.test(label)) {
			return { ok: false, reason: "invalid_hostname_label" };
		}
	}

	return { ok: true, url: parsed, origin: parsed.origin };
}

/**
 * Wraps `fetch` for all outbound cloud HTTPS traffic (LLM providers, Magpie Web, Stage 4 remote MCP):
 * - validates `validateCloudHttpsOrigin` on every request
 * - optionally restricts requests to an explicit set of allowed origins
 * - forces `redirect: "error"` and rejects any 3xx response status even on mock transports
 */
export function createControlledFetch(
	baseFetch: typeof fetch = globalThis.fetch,
	allowedOrigins?: ReadonlySet<string>,
): typeof fetch {
	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const validated = validateCloudHttpsOrigin(rawUrl);
		if (!validated.ok) {
			throw new Error(`Blocked outbound URL (${validated.reason})`);
		}
		if (allowedOrigins && !allowedOrigins.has(validated.origin)) {
			throw new Error(`Blocked outbound origin mismatch: ${validated.origin}`);
		}
		const mergedInit: RequestInit = {
			...init,
			redirect: "error",
		};
		const response = await baseFetch(input, mergedInit);
		if (response.status >= 300 && response.status < 400) {
			try {
				await response.body?.cancel();
			} catch {
				// ignore cancel failure
			}
			throw new Error(`upstream_redirect_rejected (${response.status})`);
		}
		return response;
	};
}
