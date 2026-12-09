/**
 * Shared secret-pattern screening for bot memory writes and host-side persistence.
 * Pure zero-I/O helper imported by both `packages/agent-modules/bot/` and `packages/pika-node/src/bot.ts`.
 */

export interface SecretPatternRule {
	readonly label: string;
	readonly pattern: RegExp;
}

export const SECRET_PATTERN_RULES: readonly SecretPatternRule[] = [
	{ label: "PEM private key (BEGIN PRIVATE KEY)", pattern: /BEGIN\s+(?:[A-Z0-9 -]+\s+)?PRIVATE KEY/ },
	{ label: "API secret key (sk-)", pattern: /\bsk-[A-Za-z0-9_-]{3,}/ },
	{ label: "GitHub token (ghp_)", pattern: /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/ },
	{ label: "Pika node token (pkn_)", pattern: /\bpkn_[A-Za-z0-9_-]+/ },
	{ label: "Pika owner token (pko_)", pattern: /\bpko_[A-Za-z0-9_-]+/ },
	{ label: "Bearer authorization token", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/ },
];

/** Returns a human-readable secret pattern label if `text` contains an obvious secret, or undefined when clean. */
export function findSecretPattern(text: string): string | undefined {
	for (const rule of SECRET_PATTERN_RULES) {
		if (rule.pattern.test(text)) return rule.label;
	}
	return undefined;
}
