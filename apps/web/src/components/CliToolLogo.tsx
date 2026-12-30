import type { ReactElement } from "react";
import { cn } from "./ui";

export type CliToolLogoKind =
	| "git"
	| "github"
	| "gitlab"
	| "pnpm"
	| "npm"
	| "yarn"
	| "bun"
	| "node"
	| "deno"
	| "rust"
	| "python"
	| "pytest"
	| "vitest"
	| "vite"
	| "typescript"
	| "biome"
	| "eslint"
	| "prettier"
	| "turbo"
	| "next"
	| "astro"
	| "electron"
	| "go"
	| "java"
	| "ruby"
	| "php"
	| "swift"
	| "zig"
	| "flutter"
	| "docker"
	| "kubernetes"
	| "cloudflare"
	| "terraform"
	| "aws"
	| "gcloud"
	| "azure"
	| "fly"
	| "netlify"
	| "firebase"
	| "nginx"
	| "caddy"
	| "tailscale"
	| "curl"
	| "sql"
	| "redis"
	| "mongodb"
	| "prisma"
	| "ffmpeg"
	| "ollama"
	| "huggingface"
	| "brew"
	| "playwright"
	| "linear"
	| "notion"
	| "figma"
	| "slack"
	| "supabase"
	| "vercel"
	| "stripe"
	| "sentry"
	| "jira"
	| "confluence"
	| "gdrive"
	| "gmail"
	| "gcal"
	| "gdocs"
	| "gsheets"
	| "gslides"
	| "posthog"
	| "datadog"
	| "grafana"
	| "exa"
	| "firecrawl"
	| "brave"
	| "context7";

const EXACT_CLI_LOGO: Readonly<Record<string, CliToolLogoKind>> = {
	// VCS & Git hosting
	git: "git",
	gh: "github",
	github: "github",
	glab: "gitlab",
	gitlab: "gitlab",
	// JS/TS runtimes, package managers & tooling
	pnpm: "pnpm",
	pnpx: "pnpm",
	npm: "npm",
	npx: "npm",
	yarn: "yarn",
	bun: "bun",
	bunx: "bun",
	node: "node",
	nodejs: "node",
	tsx: "node",
	"ts-node": "node",
	deno: "deno",
	tsc: "typescript",
	vitest: "vitest",
	vite: "vite",
	biome: "biome",
	eslint: "eslint",
	prettier: "prettier",
	turbo: "turbo",
	turborepo: "turbo",
	next: "next",
	nextjs: "next",
	astro: "astro",
	electron: "electron",
	playwright: "playwright",
	// Systems & backend languages
	cargo: "rust",
	rustc: "rust",
	rustup: "rust",
	"cargo-nextest": "rust",
	python: "python",
	pip: "python",
	uv: "python",
	poetry: "python",
	ruff: "python",
	pytest: "pytest",
	go: "go",
	gofmt: "go",
	"golangci-lint": "go",
	java: "java",
	javac: "java",
	mvn: "java",
	gradle: "java",
	gradlew: "java",
	ruby: "ruby",
	bundle: "ruby",
	gem: "ruby",
	rails: "ruby",
	php: "php",
	composer: "php",
	swift: "swift",
	xcodebuild: "swift",
	zig: "zig",
	flutter: "flutter",
	dart: "flutter",
	// Cloud, containers & networking
	docker: "docker",
	"docker-compose": "docker",
	podman: "docker",
	kubectl: "kubernetes",
	kubernetes: "kubernetes",
	k8s: "kubernetes",
	helm: "kubernetes",
	k9s: "kubernetes",
	wrangler: "cloudflare",
	cloudflared: "cloudflare",
	cloudflare: "cloudflare",
	terraform: "terraform",
	tofu: "terraform",
	aws: "aws",
	gcloud: "gcloud",
	gcp: "gcloud",
	gsutil: "gcloud",
	az: "azure",
	azure: "azure",
	fly: "fly",
	flyctl: "fly",
	netlify: "netlify",
	firebase: "firebase",
	nginx: "nginx",
	caddy: "caddy",
	tailscale: "tailscale",
	curl: "curl",
	wget: "curl",
	http: "curl",
	// Databases, media & AI CLIs
	sqlite: "sql",
	sqlite3: "sql",
	postgres: "sql",
	postgresql: "sql",
	psql: "sql",
	mysql: "sql",
	duckdb: "sql",
	redis: "redis",
	"redis-cli": "redis",
	mongo: "mongodb",
	mongosh: "mongodb",
	mongodb: "mongodb",
	prisma: "prisma",
	ffmpeg: "ffmpeg",
	ffprobe: "ffmpeg",
	ollama: "ollama",
	hf: "huggingface",
	huggingface: "huggingface",
	brew: "brew",
	// MCP SaaS, productivity & observability
	linear: "linear",
	notion: "notion",
	figma: "figma",
	slack: "slack",
	supabase: "supabase",
	vercel: "vercel",
	stripe: "stripe",
	sentry: "sentry",
	jira: "jira",
	confluence: "confluence",
	gdrive: "gdrive",
	"google-drive": "gdrive",
	google_drive: "gdrive",
	gmail: "gmail",
	gcal: "gcal",
	"google-calendar": "gcal",
	google_calendar: "gcal",
	gdocs: "gdocs",
	"google-docs": "gdocs",
	google_docs: "gdocs",
	gsheets: "gsheets",
	"google-sheets": "gsheets",
	google_sheets: "gsheets",
	gslides: "gslides",
	"google-slides": "gslides",
	google_slides: "gslides",
	posthog: "posthog",
	datadog: "datadog",
	grafana: "grafana",
	exa: "exa",
	firecrawl: "firecrawl",
	brave: "brave",
	"brave-search": "brave",
	brave_search: "brave",
	context7: "context7",
};

/** Canonical human-readable product names for MCP server chips (CLI chips always keep raw command short names). */
const MCP_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	github: "GitHub",
	gitlab: "GitLab",
	linear: "Linear",
	notion: "Notion",
	figma: "Figma",
	slack: "Slack",
	supabase: "Supabase",
	vercel: "Vercel",
	stripe: "Stripe",
	sentry: "Sentry",
	cloudflare: "Cloudflare",
	docker: "Docker",
	kubernetes: "Kubernetes",
	k8s: "Kubernetes",
	playwright: "Playwright",
	postgres: "PostgreSQL",
	postgresql: "PostgreSQL",
	sqlite: "SQLite",
	mysql: "MySQL",
	duckdb: "DuckDB",
	redis: "Redis",
	mongodb: "MongoDB",
	prisma: "Prisma",
	aws: "AWS",
	gcp: "Google Cloud",
	gcloud: "Google Cloud",
	azure: "Azure",
	firebase: "Firebase",
	netlify: "Netlify",
	fly: "Fly.io",
	jira: "Jira",
	confluence: "Confluence",
	gdrive: "Google Drive",
	"google-drive": "Google Drive",
	google_drive: "Google Drive",
	gmail: "Gmail",
	gcal: "Google Calendar",
	"google-calendar": "Google Calendar",
	google_calendar: "Google Calendar",
	gdocs: "Google Docs",
	"google-docs": "Google Docs",
	google_docs: "Google Docs",
	gsheets: "Google Sheets",
	"google-sheets": "Google Sheets",
	google_sheets: "Google Sheets",
	gslides: "Google Slides",
	"google-slides": "Google Slides",
	google_slides: "Google Slides",
	posthog: "PostHog",
	datadog: "Datadog",
	grafana: "Grafana",
	exa: "Exa",
	firecrawl: "Firecrawl",
	brave: "Brave",
	"brave-search": "Brave Search",
	brave_search: "Brave Search",
	context7: "Context7",
	tavily: "Tavily",
	perplexity: "Perplexity",
	huggingface: "Hugging Face",
	ollama: "Ollama",
	magpie_web_search: "Web Search",
	"magpie-web-search": "Web Search",
};

function normalizeLookupKey(raw: string): string {
	return (raw.trim().split(/\s+/)[0] ?? "").toLowerCase();
}

function stripMcpServerSuffix(key: string): string {
	return key.replace(/[-_](?:mcp|server)$/i, "").replace(/^mcp[-_]/i, "");
}

/** Maps a CLI binary or MCP server name (e.g. `git`, `github-mcp`, `python3.12`, `gcal`) to a brand logo kind, or `null`. */
export function classifyCliToolLogo(name: string): CliToolLogoKind | null {
	const key = normalizeLookupKey(name);
	if (!key) return null;
	const exact = EXACT_CLI_LOGO[key];
	if (exact) return exact;
	const stripped = stripMcpServerSuffix(key);
	if (stripped !== key && EXACT_CLI_LOGO[stripped]) return EXACT_CLI_LOGO[stripped]!;
	if (/^python\d+(?:\.\d+)?$/.test(key) || /^pip\d+(?:\.\d+)?$/.test(key)) return "python";
	if (/^node\d+$/.test(key)) return "node";
	if (/^psql\d+$/.test(key) || /^sqlite\d+$/.test(key)) return "sql";
	return null;
}

/** Formats an MCP server identifier into a canonical product display name (e.g. `github-mcp` -> `GitHub`, `gcal` -> `Google Calendar`). */
export function formatMcpServerName(rawServer: string): string {
	const key = normalizeLookupKey(rawServer);
	if (!key) return rawServer;
	const exact = MCP_DISPLAY_NAMES[key];
	if (exact) return exact;
	const stripped = stripMcpServerSuffix(key);
	if (stripped !== key && MCP_DISPLAY_NAMES[stripped]) return MCP_DISPLAY_NAMES[stripped]!;
	return rawServer;
}

/** Compact single-path filled SVG marks (`viewBox="0 0 16 16"`, `fill="currentColor"`). */
const SINGLE_FILL_MARKS: Partial<Record<CliToolLogoKind, { d: string; evenOdd?: boolean }>> = {
	git: {
		d: "M14.7 7.3 8.7 1.3a1 1 0 0 0-1.4 0L5.9 2.7l1.8 1.8a1.25 1.25 0 0 1 1.6 1.6l1.7 1.7a1.25 1.25 0 1 1-.75.75L8.65 6.95v4.3a1.25 1.25 0 1 1-1.05-.05V6.8a1.25 1.25 0 0 1-.68-1.64L5.15 3.4 1.3 7.3a1 1 0 0 0 0 1.4l6 6a1 1 0 0 0 1.4 0l6-6a1 1 0 0 0 0-1.4Z",
	},
	github: {
		d: "M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A8 8 0 0 1 0 8c0-4.42 3.58-8 8-8Z",
	},
	gitlab: {
		d: "M8 14.3 1.4 9.5a.8.8 0 0 1-.29-.9L2.8 3.2a.4.4 0 0 1 .76 0l1.52 4.6h5.84l1.52-4.6a.4.4 0 0 1 .76 0l1.69 5.4a.8.8 0 0 1-.29.9L8 14.3Z",
	},
	npm: {
		d: "M3 1.5h10A1.5 1.5 0 0 1 14.5 3v10a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 13V3A1.5 1.5 0 0 1 3 1.5ZM4 4.5v7h2.5V6.75h2.2V11.5H12v-7H4Z",
		evenOdd: true,
	},
	cloudflare: {
		d: "M11.8 12H4.3a2.6 2.6 0 0 1-.4-5.17 3.6 3.6 0 0 1 6.94-1.08A2.85 2.85 0 0 1 14.5 8.5c0 1.93-1.2 3.5-2.7 3.5Z",
	},
	supabase: {
		d: "M8.9 14.3c-.4.5-1.2.2-1.2-.4V9.3H3.4c-.7 0-1.1-.8-.6-1.4l5.3-6.2c.4-.5 1.2-.2 1.2.4v4.6h4.3c.7 0 1.1.8.6 1.4l-5.3 6.2Z",
	},
	vercel: { d: "M8 2.4 14.2 13H1.8L8 2.4Z" },
	swift: {
		d: "M13.8 11.4c.55-.85.8-1.95.6-3.1-.35-2.15-1.8-4.25-3.95-5.6 1.2 1.85 1.55 3.9.85 5.45-1.4-1.05-3.1-2.6-4.7-4.45.75 1.75 2 3.5 3.45 4.85-1.7-.7-3.65-2.05-5.45-3.75 1.05 2.15 2.85 4.2 5.05 5.3-1.6.55-3.5.45-5.35-.45C5.9 12.1 8.85 13.45 11.55 12.9c.95-.2 1.65.1 2.45.75-.05-.8-.25-1.6-.2-2.25Z",
	},
	zig: {
		d: "M2 4.2h4.6L4.2 7.4V11.8H2V4.2Zm12 7.6H9.4l2.4-3.2V4.2H14v7.6ZM6.6 4.2h5.2L6.6 11.8H4.2l5.2-5.4H6.6V4.2Z",
	},
	azure: {
		d: "M6.5 2.5h3.2L5.6 12.2H2.2L6.5 2.5Zm3.6 1.8L14 13.5H7.2l2.9-2.2-1.4-3.6 1.4-3.4Z",
	},
	firebase: {
		d: "M3.6 11.8 5.2 2.5c.1-.55.85-.65 1.1-.15l1.65 3.1 2.3-2.2c.4-.4 1.1-.15 1.18.42l1.17 8.13-4.6 2.6-4.4-2.6Z",
	},
	nginx: {
		d: "M8 1.5 13.8 4.85v6.3L8 14.5 2.2 11.15v-6.3L8 1.5ZM5.7 5.2v5.6h1.3V7.3l2.4 3.5h1V5.2H9.1v3.4L6.7 5.2H5.7Z",
		evenOdd: true,
	},
	mongodb: {
		d: "M8.3 1.4C6.4 3.6 4.8 5.8 4.8 8.6c0 2.2 1.25 3.9 2.9 4.65l.3 1.35.4-1.35c1.65-.75 2.8-2.45 2.8-4.65 0-2.8-1.4-5-2.9-7.2Z",
	},
	prisma: {
		d: "M8.5 1.8a.8.8 0 0 0-1.4 0L2.6 11.1a.8.8 0 0 0 .35 1.05l3.9 2a.9.9 0 0 0 .75.02l5.4-2.1a.8.8 0 0 0 .42-1.1L8.5 1.8Zm-.3 2.5 3.4 6.8-3.8 1.45L8.2 4.3Z",
		evenOdd: true,
	},
	jira: {
		d: "M13.5 2.2H8.1a2.4 2.4 0 0 0 2.4 2.4h1v1a2.4 2.4 0 0 0 2.4 2.4V2.6a.4.4 0 0 0-.4-.4Zm-2.9 2.9H5.2a2.4 2.4 0 0 0 2.4 2.4h1v1a2.4 2.4 0 0 0 2.4 2.4V5.5a.4.4 0 0 0-.4-.4ZM7.7 8H2.3a2.4 2.4 0 0 0 2.4 2.4h1v1a2.4 2.4 0 0 0 2.4 2.4V8.4a.4.4 0 0 0-.4-.4Z",
	},
	confluence: {
		d: "M2.5 10.6c-.25.4-.5.85-.65 1.15a.5.5 0 0 0 .25.68l2.4 1.1a.5.5 0 0 0 .66-.24c.18-.35.42-.8.72-1.25.95-1.45 2-1.3 3.7-.5l2.3 1.05a.5.5 0 0 0 .67-.25l1.05-2.35a.5.5 0 0 0-.25-.66l-2.3-1.05c-3.15-1.45-6.1-1.35-8.55 2.32ZM13.5 5.4c.25-.4.5-.85.65-1.15a.5.5 0 0 0-.25-.68l-2.4-1.1a.5.5 0 0 0-.66.24c-.18.35-.42.8-.72 1.25-.95 1.45-2 1.3-3.7.5L4.12 3.4a.5.5 0 0 0-.67.25L2.4 6a.5.5 0 0 0 .25.66l2.3 1.05c3.15 1.45 6.1 1.35 8.55-2.31Z",
	},
	firecrawl: {
		d: "M8.6 1.5c.3 2.1-1 3.3-1.8 4.2-.8.9-1.1 1.8-.6 2.6.5-.5.9-1.1 1-1.9 1.6 1.2 2.8 3.2 2.4 5.3-.3 1.6-1.6 2.8-3.3 2.8-2.3 0-4.1-1.9-4.1-4.3 0-2.6 1.7-4.5 3.6-6.2 1-.9 2-1.8 2.8-2.5Zm2.5 3.7c1.6 1.5 2.7 3.4 2.7 5.3 0 2.3-1.5 4-3.7 4 1.3-1 1.9-2.4 1.8-4-.1-1.8-.8-3.5-.8-5.3Z",
	},
	brave: {
		d: "M12.7 3.4 11.4 2H4.6L3.3 3.4 2 4.8l1.1 4.6L5.6 13l2.4 1.4 2.4-1.4 2.5-3.6L14 4.8l-1.3-1.4ZM8 12.1 5.5 9.8l1.1-2.5-1.2-1.4L8 4.4l2.6 1.5-1.2 1.4 1.1 2.5L8 12.1Z",
		evenOdd: true,
	},
	exa: {
		d: "M3 2.5h10v2.2H5.6v2.2h6.2v2.1H5.6v2.3H13v2.2H3v-11Z",
	},
};

function renderCliLogo(kind: CliToolLogoKind): ReactElement {
	const single = SINGLE_FILL_MARKS[kind];
	if (single) {
		return <path fill="currentColor" fillRule={single.evenOdd ? "evenodd" : undefined} d={single.d} />;
	}
	switch (kind) {
		case "pnpm":
			return (
				<>
					<rect x="1" y="1" width="4" height="4" rx="0.5" fill="currentColor" />
					<rect x="6" y="1" width="4" height="4" rx="0.5" fill="currentColor" />
					<rect x="11" y="1" width="4" height="4" rx="0.5" fill="currentColor" />
					<rect x="11" y="6" width="4" height="4" rx="0.5" fill="currentColor" />
					<rect x="6" y="6" width="4" height="4" rx="0.5" fill="var(--color-muted)" />
					<rect x="1" y="11" width="4" height="4" rx="0.5" fill="var(--color-muted)" />
					<rect x="6" y="11" width="4" height="4" rx="0.5" fill="var(--color-muted)" />
					<rect x="11" y="11" width="4" height="4" rx="0.5" fill="var(--color-muted)" />
				</>
			);
		case "yarn":
			return (
				<>
					<circle cx="8" cy="8" r="6.25" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M5.2 11.8c.7-1.6 1.5-2.7 2.8-3.6 1.1-.7 2-1.7 2.2-3M4.5 7.5c1.5.2 2.9 1.1 3.8 2.6M7.2 4.3c1.6.9 2.7 2.4 3.2 4.3"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinecap="round"
					/>
				</>
			);
		case "bun":
			return (
				<>
					<path
						d="M8 2.2c3.8 0 6.5 2.4 6.5 5.6 0 3-2.6 5.4-6.5 5.4S1.5 10.8 1.5 7.8c0-3.2 2.7-5.6 6.5-5.6Z"
						fill="currentColor"
						fillOpacity="0.28"
						stroke="currentColor"
						strokeWidth="1.25"
					/>
					<circle cx="5.7" cy="7.6" r="1.05" fill="var(--color-ink)" />
					<circle cx="10.3" cy="7.6" r="1.05" fill="var(--color-ink)" />
					<path d="M7 9.4c.55.55 1.45.55 2 0" fill="none" stroke="var(--color-ink)" strokeWidth="1.1" strokeLinecap="round" />
				</>
			);
		case "node":
			return (
				<>
					<path
						d="M8 1.6 13.7 4.9v6.2L8 14.4 2.3 11.1V4.9L8 1.6Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.3"
						strokeLinejoin="round"
					/>
					<path
						d="M5.75 10.4V5.6l4.5 4.8V5.6"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "deno":
			return (
				<>
					<circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.35" />
					<path
						d="M4.6 9.8c0-2.5 1.8-4.5 4.3-4.5 1.5 0 2.5.7 2.5 1.8 0 .9-.7 1.5-1.7 1.6l.6 3.5H5.8c-.7-.6-1.2-1.5-1.2-2.4Z"
						fill="currentColor"
					/>
				</>
			);
		case "rust":
			return (
				<>
					<circle
						cx="8"
						cy="8"
						r="5.5"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.3"
						strokeDasharray="2.3 1.15"
					/>
					<path
						d="M5.75 10.6V5.55h2.45c1.1 0 1.75.56 1.75 1.48 0 .7-.4 1.18-1.08 1.38l1.28 2.19H8.82l-1.1-2h-.78v2H5.75Zm1.19-2.92h1.1c.48 0 .76-.24.76-.64 0-.38-.28-.6-.76-.6h-1.1v1.24Z"
						fill="currentColor"
					/>
				</>
			);
		case "python":
			return (
				<>
					<path
						d="M7.9 1.75c-2.3 0-2.16 1-2.16 1v1.04h2.2v.32H4.86S3.4 3.94 3.4 6.26s1.28 2.24 1.28 2.24h.76V7.42s-.04-1.28 1.26-1.28h2.16s1.22.02 1.22-1.18V3.02S10.27 1.75 7.9 1.75Zm-1.2.72a.4.4 0 1 1 0 .8.4.4 0 0 1 0-.8Z"
						fill="currentColor"
					/>
					<path
						d="M8.1 14.25c2.3 0 2.16-1 2.16-1v-1.04h-2.2v-.32h3.08s1.46.17 1.46-2.15-1.28-2.24-1.28-2.24h-.76v1.08s.04 1.28-1.26 1.28H7.14s-1.22-.02-1.22 1.18v1.94s-.19 1.27 2.18 1.27Zm1.2-.72a.4.4 0 1 1 0-.8.4.4 0 0 1 0 .8Z"
						fill="var(--color-cli-amber)"
					/>
				</>
			);
		case "pytest":
			return (
				<>
					<rect x="2" y="2.2" width="12" height="2.1" rx="0.6" fill="var(--color-muted)" />
					<rect x="2.6" y="5.2" width="2" height="8.5" rx="0.6" fill="#0a9edc" />
					<rect x="5.5" y="5.2" width="2" height="6.8" rx="0.6" fill="#74c043" />
					<rect x="8.4" y="5.2" width="2" height="5.4" rx="0.6" fill="#e5a900" />
					<rect x="11.3" y="5.2" width="2" height="4.1" rx="0.6" fill="#d94848" />
				</>
			);
		case "vitest":
			return (
				<>
					<path d="M2.2 4.5 7.6 13.8l6.2-10.6-3.4.8-2.8 4.8L5.2 4.2l-3 .3Z" fill="currentColor" />
					<path d="M9.6 1.8 6.4 7.4h2.5L7.6 12l4.4-6.4H9.4l.2-3.8Z" fill="var(--color-cli-amber)" />
				</>
			);
		case "vite":
			return (
				<>
					<path
						d="M14.2 3.1 8.35 13.6a.4.4 0 0 1-.7 0L1.8 3.1a.4.4 0 0 1 .42-.58l5.78 1.03 5.78-1.03a.4.4 0 0 1 .42.58Z"
						fill="currentColor"
						fillOpacity="0.22"
						stroke="currentColor"
						strokeWidth="1.15"
						strokeLinejoin="round"
					/>
					<path d="M9.6 2 6.6 7.5h2.3l-1.1 4.2 3.8-6H9.3L9.6 2Z" fill="var(--color-cli-amber)" />
				</>
			);
		case "typescript":
			return (
				<>
					<rect
						x="2"
						y="2"
						width="12"
						height="12"
						rx="2.2"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M4.2 6.2h3.4v1H6.45v3.6h-1.1V7.2H4.2v-1Zm4.1 3.55c.34.25.8.4 1.32.4.55 0 .88-.2.88-.52 0-.3-.2-.45-.86-.62l-.38-.1c-.82-.22-1.25-.62-1.25-1.3 0-.82.7-1.41 1.76-1.41.64 0 1.18.17 1.56.45l-.44.84c-.33-.22-.72-.35-1.13-.35-.47 0-.75.18-.75.46 0 .27.2.42.82.58l.39.1c.92.24 1.35.64 1.35 1.34 0 .88-.73 1.46-1.88 1.46-.75 0-1.36-.2-1.8-.53l.41-.8Z"
						fill="currentColor"
					/>
				</>
			);
		case "biome":
			return (
				<>
					<path
						d="M8 2.2 14 12.8H2L8 2.2Z"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinejoin="round"
					/>
					<path d="M5.4 10.6c1.2-1.5 3.6-1.8 5.2-.4" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
				</>
			);
		case "eslint":
			return (
				<>
					<path
						d="M8 1.6 13.7 4.9v6.2L8 14.4 2.3 11.1V4.9L8 1.6Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinejoin="round"
					/>
					<path d="M8 4.4 11.1 6.2v3.6L8 11.6 4.9 9.8V6.2L8 4.4Z" fill="currentColor" />
				</>
			);
		case "prettier":
			return (
				<>
					<rect x="2.2" y="2.6" width="8.2" height="1.8" rx="0.9" fill="#56b3b4" />
					<rect x="2.2" y="5.6" width="5.2" height="1.8" rx="0.9" fill="#ea5e5e" />
					<rect x="8.4" y="5.6" width="4.8" height="1.8" rx="0.9" fill="#f7b93e" />
					<rect x="2.2" y="8.6" width="8.6" height="1.8" rx="0.9" fill="#bf85bf" />
					<rect x="2.2" y="11.6" width="4.6" height="1.8" rx="0.9" fill="#56b3b4" />
				</>
			);
		case "turbo":
			return (
				<>
					<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="24 6" />
					<circle cx="8" cy="8" r="2.2" fill="currentColor" />
				</>
			);
		case "next":
			return (
				<>
					<circle cx="8" cy="8" r="6.2" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M5.6 10.8V5.2l5.6 6.8M10.4 5.2v3.7"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.3"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "astro":
			return (
				<>
					<path d="M6.2 2.2h3.6l2.8 8.4-2.1-.7-.9-2.7H6.4l-.9 2.7-2.1.7 2.8-8.4Z" fill="currentColor" />
					<path d="M6.3 11.4c.5 1.3 1.7 2.4 2.7 2.6-.3-.8-.1-1.6.4-2.1-.9.3-2.1.2-3.1-.5Z" fill="#ff5d01" />
				</>
			);
		case "electron":
			return (
				<>
					<circle cx="8" cy="8" r="1.4" fill="currentColor" />
					<ellipse cx="8" cy="8" rx="5.9" ry="2.4" fill="none" stroke="currentColor" strokeWidth="1.15" transform="rotate(30 8 8)" />
					<ellipse cx="8" cy="8" rx="5.9" ry="2.4" fill="none" stroke="currentColor" strokeWidth="1.15" transform="rotate(-30 8 8)" />
				</>
			);
		case "go":
			return (
				<>
					<path d="M2.2 6.2h2.8M1.8 8.3h2.4M2.5 10.4h2" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
					<circle cx="8.4" cy="8.2" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.35" />
					<circle cx="12.7" cy="8.2" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.35" />
				</>
			);
		case "java":
			return (
				<>
					<path
						d="M3.5 7.4h7.2v2.4a3.2 3.2 0 0 1-3.2 3.2h-.8a3.2 3.2 0 0 1-3.2-3.2V7.4Zm7.2.6h1.3a1.4 1.4 0 0 1 0 2.8h-1.3"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path
						d="M6.2 5.4c-.6-.9.7-1.6.1-2.6M8.7 5.4c-.6-.9.7-1.6.1-2.6"
						fill="none"
						stroke="#e05d2c"
						strokeWidth="1.2"
						strokeLinecap="round"
					/>
				</>
			);
		case "ruby":
			return (
				<path
					d="M4.5 2.4h7l2.5 3.3L8 13.8 2 5.7l2.5-3.3Zm-2.5 3.3h12M5.8 5.7 8 13.8l2.2-8.1"
					fill="currentColor"
					fillOpacity="0.18"
					stroke="currentColor"
					strokeWidth="1.2"
					strokeLinejoin="round"
				/>
			);
		case "php":
			return (
				<>
					<ellipse cx="8" cy="8" rx="6.4" ry="4.1" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M4.2 9.4 4.8 6.6h1.3c.6 0 .9.3.8.9-.1.6-.5.9-1.1.9H4.5m2.7 1 .6-2.8m.4 1.2h1.2l-.3 1.6m1.8 0 .6-2.8h1.3c.6 0 .9.3.8.9-.1.6-.5.9-1.1.9h-1.3"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.15"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "flutter":
			return (
				<>
					<path d="M9.4 1.8 3.2 8l1.9 1.9 8.1-8.1H9.4Z" fill="currentColor" fillOpacity="0.55" />
					<path d="M9.4 7.7 6.2 10.9l3.2 3.3h3.8L10 10.9l3.2-3.2H9.4Z" fill="currentColor" />
				</>
			);
		case "docker":
			return (
				<>
					<rect
						x="2.25"
						y="7.5"
						width="11.5"
						height="5.25"
						rx="1.6"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<rect x="4" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
					<rect x="6.9" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
					<rect x="9.8" y="4.5" width="2.2" height="2" rx="0.4" fill="currentColor" />
				</>
			);
		case "kubernetes":
			return (
				<>
					<circle cx="8" cy="8" r="4.6" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.25" />
					<circle cx="8" cy="8" r="1.45" fill="currentColor" />
					<path
						d="M8 1.5v2.2M8 12.3v2.2M2.3 4.8l1.9 1.1M11.8 10.1l1.9 1.1M13.7 4.8l-1.9 1.1M4.2 10.1l-1.9 1.1"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinecap="round"
					/>
				</>
			);
		case "terraform":
			return (
				<>
					<path d="M2.2 2.4 6.2 4.7v4.4L2.2 6.8V2.4Z" fill="currentColor" />
					<path d="M6.8 5 10.8 7.3v4.4L6.8 9.4V5Z" fill="currentColor" />
					<path d="M6.8 10.3 10.8 12.6V14.4L6.8 12.1v-1.8Z" fill="currentColor" fillOpacity="0.65" />
					<path d="M11.4 7.3 14.5 5.5V9.9L11.4 11.7V7.3Z" fill="currentColor" fillOpacity="0.72" />
				</>
			);
		case "aws":
			return (
				<>
					<path
						d="M3.2 7.8 4.8 3.6h1.1l1.6 4.2M3.8 6.5h3.1M8.3 3.6l.9 4.2 1-3 1 3 .9-4.2"
						fill="none"
						stroke="var(--color-ink)"
						strokeWidth="1.2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
					<path
						d="M2.2 10.5c3.4 2.1 7.9 2.1 11.2 0M11.6 9.8l2 .5-.8 1.9"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "gcloud":
			return (
				<>
					<path d="M5.2 6.2a3.3 3.3 0 0 1 6-1.2" fill="none" stroke="#ea4335" strokeWidth="1.6" strokeLinecap="round" />
					<path d="M11.2 5a2.8 2.8 0 0 1 2.7 3.8" fill="none" stroke="#4285f4" strokeWidth="1.6" strokeLinecap="round" />
					<path d="M13.9 8.8A2.6 2.6 0 0 1 11.5 12H5.2" fill="none" stroke="#34a853" strokeWidth="1.6" strokeLinecap="round" />
					<path d="M5.2 12a2.8 2.8 0 0 1 0-5.8" fill="none" stroke="#fbbc05" strokeWidth="1.6" strokeLinecap="round" />
				</>
			);
		case "fly":
			return (
				<>
					<circle cx="8" cy="6.6" r="4.3" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M5.8 6.4c.7-1.6 3.7-1.6 4.4 0M6.4 10.8 7 13.6h2l.6-2.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "netlify":
			return (
				<>
					<path
						d="M8 1.8 14.2 8 8 14.2 1.8 8 8 1.8Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinejoin="round"
					/>
					<path d="M5.4 8h5.2M8 5.4v5.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
				</>
			);
		case "caddy":
			return (
				<>
					<rect
						x="3.2"
						y="6.8"
						width="9.6"
						height="6.8"
						rx="1.6"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.25"
					/>
					<path d="M5.4 6.8V5a2.6 2.6 0 0 1 5.2 0v1.8" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
					<circle cx="8" cy="10.2" r="1.05" fill="currentColor" />
				</>
			);
		case "tailscale":
			return (
				<>
					<circle cx="3.6" cy="3.6" r="1.4" fill="currentColor" fillOpacity="0.3" />
					<circle cx="8" cy="3.6" r="1.4" fill="currentColor" fillOpacity="0.3" />
					<circle cx="12.4" cy="3.6" r="1.4" fill="currentColor" fillOpacity="0.3" />
					<circle cx="3.6" cy="8" r="1.4" fill="currentColor" />
					<circle cx="8" cy="8" r="1.4" fill="currentColor" />
					<circle cx="12.4" cy="8" r="1.4" fill="currentColor" />
					<circle cx="3.6" cy="12.4" r="1.4" fill="currentColor" fillOpacity="0.3" />
					<circle cx="8" cy="12.4" r="1.4" fill="currentColor" />
					<circle cx="12.4" cy="12.4" r="1.4" fill="currentColor" fillOpacity="0.3" />
				</>
			);
		case "curl":
			return (
				<path
					d="M4.8 4.4 2 8l2.8 3.6M11.2 4.4 14 8l-2.8 3.6M9.3 3.2 6.7 12.8"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.45"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			);
		case "sql":
			return (
				<>
					<ellipse cx="8" cy="4.4" rx="4.75" ry="1.8" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.2" />
					<path
						d="M3.25 4.4v7.2c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8V4.4M3.25 8c0 1 2.13 1.8 4.75 1.8s4.75-.8 4.75-1.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
				</>
			);
		case "redis":
			return (
				<>
					<path
						d="M8 2.4 13.8 5.2 8 8 2.2 5.2 8 2.4Z"
						fill="currentColor"
						fillOpacity="0.28"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path
						d="M2.2 8.1 8 10.9l5.8-2.8M2.2 10.9 8 13.7l5.8-2.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "ffmpeg":
			return (
				<path
					d="M2.5 3.5h5.2l-5.2 5.2v3.8l9-9h2v3.8l-5.2 5.2h5.2"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.6"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			);
		case "ollama":
			return (
				<>
					<path
						d="M5.2 5.5V3.1c0-.7.9-.9 1.2-.3l.8 1.7h1.6l.8-1.7c.3-.6 1.2-.4 1.2.3v2.4c1.2.8 1.9 2.1 1.9 3.6 0 2.5-2.1 4.4-4.7 4.4S3.3 11.6 3.3 9.1c0-1.5.7-2.8 1.9-3.6Z"
						fill="currentColor"
						fillOpacity="0.14"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<circle cx="6.3" cy="8.5" r="0.85" fill="currentColor" />
					<circle cx="9.7" cy="8.5" r="0.85" fill="currentColor" />
				</>
			);
		case "huggingface":
			return (
				<>
					<circle cx="8" cy="8" r="5.8" fill="currentColor" fillOpacity="0.24" stroke="currentColor" strokeWidth="1.2" />
					<circle cx="6.1" cy="6.9" r="0.85" fill="var(--color-ink)" />
					<circle cx="9.9" cy="6.9" r="0.85" fill="var(--color-ink)" />
					<path d="M5.8 9.6c.7.9 3.7.9 4.4 0" fill="none" stroke="var(--color-ink)" strokeWidth="1.15" strokeLinecap="round" />
				</>
			);
		case "brew":
			return (
				<>
					<rect
						x="3.2"
						y="5.5"
						width="7.2"
						height="7.8"
						rx="1.4"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.25"
					/>
					<path
						d="M10.4 7.2h1.6a1.4 1.4 0 0 1 0 2.8h-1.6M3.6 5.5c0-1.4 1.2-2.2 2.4-2.2.7 0 1.2.3 1.6.7.5-.4 1-.6 1.7-.5 1 .1 1.6.9 1.6 2"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinecap="round"
					/>
				</>
			);
		case "playwright":
			return (
				<>
					<path
						d="M2.2 4.2c1.8-.8 3.8-.8 5.6 0v3.9c0 2-1.3 3.4-2.8 4-1.5-.6-2.8-2-2.8-4V4.2Z"
						fill="currentColor"
						fillOpacity="0.22"
						stroke="currentColor"
						strokeWidth="1.15"
						strokeLinejoin="round"
					/>
					<path
						d="M8.2 5.4c1.8-.8 3.8-.8 5.6 0v3.7c0 2-1.3 3.4-2.8 4-1.5-.6-2.8-2-2.8-4V5.4Z"
						fill="#d65348"
						fillOpacity="0.24"
						stroke="#d65348"
						strokeWidth="1.15"
						strokeLinejoin="round"
					/>
				</>
			);
		case "linear":
			return (
				<>
					<circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.25" />
					<path
						d="M3.4 9.5 6.5 12.6M2.7 7.1 8.9 13.3M4.4 4.4 11.6 11.6"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeLinecap="round"
					/>
				</>
			);
		case "notion":
			return (
				<>
					<rect
						x="2.2"
						y="2.2"
						width="11.6"
						height="11.6"
						rx="2"
						fill="currentColor"
						fillOpacity="0.1"
						stroke="currentColor"
						strokeWidth="1.25"
					/>
					<path d="M5.4 11V5l5.2 6V5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
				</>
			);
		case "figma":
			return (
				<>
					<rect x="4.6" y="1.6" width="3.4" height="4.2" rx="1.7" fill="#f24e1e" />
					<rect x="8" y="1.6" width="3.4" height="4.2" rx="1.7" fill="#ff7262" />
					<rect x="4.6" y="5.8" width="3.4" height="4.2" rx="1.7" fill="#a259ff" />
					<circle cx="9.7" cy="7.9" r="1.95" fill="#1abcfe" />
					<path d="M4.6 11.7a1.7 1.7 0 0 1 1.7-1.7H8v2.2a2 2 0 1 1-3.4-1.4v.9Z" fill="#0acf83" />
				</>
			);
		case "slack":
			return (
				<>
					<rect x="6.6" y="1.8" width="2" height="4.6" rx="1" fill="#36c5f0" />
					<rect x="9.6" y="6.6" width="4.6" height="2" rx="1" fill="#2eb67d" />
					<rect x="7.4" y="9.6" width="2" height="4.6" rx="1" fill="#ecb22e" />
					<rect x="1.8" y="7.4" width="4.6" height="2" rx="1" fill="#e01e5a" />
					<circle cx="5.2" cy="5.2" r="1.15" fill="#36c5f0" />
					<circle cx="10.8" cy="5.2" r="1.15" fill="#2eb67d" />
					<circle cx="10.8" cy="10.8" r="1.15" fill="#ecb22e" />
					<circle cx="5.2" cy="10.8" r="1.15" fill="#e01e5a" />
				</>
			);
		case "stripe":
			return (
				<>
					<rect
						x="2"
						y="2"
						width="12"
						height="12"
						rx="2.4"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M10.2 6.2c0-.9-.8-1.4-2.1-1.4-1.2 0-2.1.5-2.1 1.4 0 1.9 4.3 1.1 4.3 3.4 0 1.1-1 1.7-2.4 1.7-1.1 0-2-.3-2.5-.8"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.4"
						strokeLinecap="round"
					/>
				</>
			);
		case "sentry":
			return (
				<path
					fill="none"
					stroke="currentColor"
					strokeWidth="1.35"
					strokeLinecap="round"
					strokeLinejoin="round"
					d="M8.6 2.8a.7.7 0 0 0-1.2 0L2.3 11.6a.7.7 0 0 0 .6 1.05h2.4a4.2 4.2 0 0 1 4.2-4.2M6.2 7.2a5.5 5.5 0 0 1 5.5 5.45h1.4a.7.7 0 0 0 .6-1.05L8.6 2.8"
				/>
			);
		case "gdrive":
			return (
				<>
					<path d="M5.6 2.4h4.8l4 7h-4.8l-4-7Z" fill="#fbbc04" />
					<path d="M1.6 9.4 5.6 2.4 8 6.6 4 13.6 1.6 9.4Z" fill="#0f9d58" />
					<path d="M4 13.6 6.4 9.4h8L12 13.6H4Z" fill="#4285f4" />
				</>
			);
		case "gmail":
			return (
				<>
					<rect
						x="1.8"
						y="3.2"
						width="12.4"
						height="9.6"
						rx="1.6"
						fill="currentColor"
						fillOpacity="0.1"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path
						d="M2.4 4.2 8 8.6l5.6-4.4"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.45"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</>
			);
		case "gcal":
			return (
				<>
					<rect
						x="2"
						y="2.8"
						width="12"
						height="11"
						rx="1.8"
						fill="currentColor"
						fillOpacity="0.12"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path d="M2.2 6h11.6M5.4 1.8v2.2M10.6 1.8v2.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
					<path d="M6.4 8.8h3.2M8 8.8v3" stroke="#ea4335" strokeWidth="1.3" strokeLinecap="round" />
				</>
			);
		case "gdocs":
			return (
				<>
					<path
						d="M4 2h5.2l3 3v9H4a.8.8 0 0 1-.8-.8V2.8A.8.8 0 0 1 4 2Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path d="M5.5 7.4h5M5.5 9.6h5M5.5 11.8h3.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
				</>
			);
		case "gsheets":
			return (
				<>
					<path
						d="M4 2h5.2l3 3v9H4a.8.8 0 0 1-.8-.8V2.8A.8.8 0 0 1 4 2Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path d="M5.2 7.5h5.6v4.4H5.2V7.5Zm0 2.2h5.6M8 7.5v4.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
				</>
			);
		case "gslides":
			return (
				<>
					<path
						d="M4 2h5.2l3 3v9H4a.8.8 0 0 1-.8-.8V2.8A.8.8 0 0 1 4 2Z"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<rect x="5.2" y="7.4" width="5.6" height="4.2" rx="0.5" fill="none" stroke="currentColor" strokeWidth="1.15" />
				</>
			);
		case "posthog":
			return (
				<>
					<rect x="2.2" y="8.8" width="2.5" height="4.8" rx="0.6" fill="#1d4aff" />
					<rect x="6.7" y="5.6" width="2.5" height="8" rx="0.6" fill="#f9bd2b" />
					<rect x="11.2" y="2.8" width="2.5" height="10.8" rx="0.6" fill="#f54e00" />
				</>
			);
		case "datadog":
			return (
				<>
					<path
						d="M8 1.8 13.4 4.2v4.3c0 2.9-2.2 4.8-5.4 5.7-3.2-.9-5.4-2.8-5.4-5.7V4.2L8 1.8Z"
						fill="currentColor"
						fillOpacity="0.18"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinejoin="round"
					/>
					<path d="M6.2 5.4h1.7a2.5 2.5 0 0 1 0 5H6.2v-5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
				</>
			);
		case "grafana":
			return (
				<>
					<circle
						cx="8"
						cy="8"
						r="5.2"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.35"
						strokeDasharray="3.2 1.8"
					/>
					<circle cx="8" cy="8" r="2.2" fill="currentColor" />
				</>
			);
		case "context7":
			return (
				<>
					<rect
						x="2"
						y="2"
						width="12"
						height="12"
						rx="2.4"
						fill="currentColor"
						fillOpacity="0.16"
						stroke="currentColor"
						strokeWidth="1.2"
					/>
					<path d="M5.4 5.4h5.2L7.4 11" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
				</>
			);
		default:
			return <circle cx="8" cy="8" r="5" fill="currentColor" />;
	}
}

export interface CliToolLogoProps {
	kind: CliToolLogoKind;
	size?: number;
	className?: string;
}

/** Crisp 12px brand logo for common CLI binaries and MCP servers rendered inside neutral Worklog chips. */
export function CliToolLogo({ kind, size = 12, className }: CliToolLogoProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			aria-hidden="true"
			data-cli-logo={kind}
			className={cn("inline-block shrink-0 cli-logo", `cli-logo-${kind}`, className)}
		>
			{renderCliLogo(kind)}
		</svg>
	);
}
