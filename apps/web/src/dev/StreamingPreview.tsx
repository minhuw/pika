import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/icons";
import { Markdown, MarkdownFileOpenerContext, type MarkdownFileTarget } from "../components/Markdown";
import { StreamingMarkdown } from "../components/StreamingMarkdown";
import { cx } from "../components/ui";
import { StatusGlyph } from "../nodes/workspace/status";

type CadenceId = "coalesced" | "bursty" | "jagged";
type ScenarioId = "mixed" | "code";
type ViewMode = "compare" | "smooth";

interface CadenceSpec {
	readonly id: CadenceId;
	readonly label: string;
	readonly intervalMs: number;
	readonly chunkChars: readonly number[];
}

const CADENCES: readonly CadenceSpec[] = [
	{ id: "coalesced", label: "33ms Coalesced", intervalMs: 36, chunkChars: [3, 5, 4, 6, 3, 7, 4] },
	{ id: "bursty", label: "120ms Bursty", intervalMs: 120, chunkChars: [14, 24, 10, 32, 18, 28, 12] },
	{ id: "jagged", label: "240ms Jagged", intervalMs: 240, chunkChars: [42, 18, 64, 26, 52, 34] },
];

const SCENARIOS: readonly { id: ScenarioId; label: string; markdown: string }[] = [
	{
		id: "mixed",
		label: "CN/EN + Links + Table + Code",
		markdown: [
			"### 根因定位与修复方案",
			"",
			"刚才核对了 [schema.rs](file:///Users/minhuw/Code/pika/crates/pika-core/src/catalog/schema.rs#L20-L35) 与 [StreamingMarkdown.tsx](file:///Users/minhuw/Code/pika/apps/web/src/components/StreamingMarkdown.tsx#L515-L645)，发现 **两处直接导致流式抖动的根因**：",
			"",
			"- 缓冲排空后误将 `lastTimeRef.current` 置为 `0` 而非 `null`，导致下一个网络包到达的第 1 帧瞬间跳变 **~45%**。",
			"- 末尾活跃块在流式阶段没有做不完整语法自愈：`[schema.rs](file:///...)`、`**加粗**` 与 `` `行内代码` `` 会先裸露原始字符，再在闭合瞬间整行塌缩重排（可对照 [OpenAI Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/) 的流式闭合思路）。",
			"",
			"| 模块 | 改造前现象 | 改造后表现 |",
			"| --- | --- | --- |",
			"| rAF 节流器 | 停顿后首帧大跳 + 中文按空格空扫 | 速度 EMA 匀速滑行 + CJK 自然边界 |",
			"| 文件链接 | 先展开两行 `file://` 绝对路径再塌缩 | 首字符起即渲染芯片且零帧跳过隐藏 URL |",
			"| 行内语法 | 裸露 `**`、`~~`、`` ` `` 闪跳 | 实时闭合（含 CommonMark 尾空格处理） |",
			"| 末尾光标 | 独立占底行，结束时高度上跳 | 纯 CSS 内联尾随，零布局高度抖动 |",
			"",
			"核心速度平滑逻辑如下：",
			"",
			"```ts",
			"const drainWindow = backlog > 160 ? 85 : 145;",
			"const desiredSpeed = Math.max(0.035, backlog / drainWindow);",
			"const alpha = 1 - (1 - (desiredSpeed > speed ? 0.24 : 0.12)) ** frames;",
			"speed += (desiredSpeed - speed) * alpha;",
			"```",
			"",
			"你可以切换顶部的 **120ms Bursty / 240ms Jagged** 网络档位，观察左右两侧在 `file://` 链接、加粗中英文混排、表格与代码块出现时的帧间平滑度差异。",
		].join("\n"),
	},
	{
		id: "code",
		label: "Multi-block Code + Docs",
		markdown: [
			"### 统一 MCP 卡片与流式高亮验证",
			"",
			"已把共享原语抽离到 [card.tsx](file:///Users/minhuw/Code/pika/apps/web/src/session/tools/card.tsx)，并接入 [mcp.tsx](file:///Users/minhuw/Code/pika/apps/web/src/session/tools/mcp.tsx) 与 [bash.tsx](file:///Users/minhuw/Code/pika/apps/web/src/session/tools/bash.tsx)。",
			"",
			"```rust",
			"pub fn init_schema(tx: &mut dyn MetaTx) -> Result<()> {",
			"    tx.execute_batch(CATALOG_SCHEMA_SQL)?;",
			"    #[cfg(not(target_arch = \"wasm32\"))]",
			"    tx.execute_batch(\"PRAGMA user_version = 1;\")?;",
			"    Ok(())",
			"}",
			"```",
			"",
			"完成后的历史块会进入 `FrozenMarkdownBlock`（**0 次重复解析**），只有末尾正在生长的区块随帧推进，且 **滚动锚点与选区保持稳定**。",
		].join("\n"),
	},
];

export function StreamingPreview() {
	const [cadenceId, setCadenceId] = useState<CadenceId>("bursty");
	const [scenarioId, setScenarioId] = useState<ScenarioId>("mixed");
	const [viewMode, setViewMode] = useState<ViewMode>("compare");
	const [paused, setPaused] = useState(false);
	const [runId, setRunId] = useState(1);
	const [fedLen, setFedLen] = useState(0);
	const [lastOpened, setLastOpened] = useState<MarkdownFileTarget | null>(null);

	const cadence = useMemo(() => CADENCES.find((c) => c.id === cadenceId) ?? CADENCES[1]!, [cadenceId]);
	const scenario = useMemo(() => SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0]!, [scenarioId]);
	const fullText = scenario.markdown;

	const chunkIdxRef = useRef(0);
	const streaming = fedLen < fullText.length;

	const restart = useCallback(() => {
		chunkIdxRef.current = 0;
		setFedLen(0);
		setPaused(false);
		setRunId((n) => n + 1);
	}, []);

	useEffect(() => {
		chunkIdxRef.current = 0;
		setFedLen(0);
		setPaused(false);
		setRunId((n) => n + 1);
	}, [scenarioId, cadenceId]);

	useEffect(() => {
		if (paused || fedLen >= fullText.length) return;
		const timer = setTimeout(() => {
			const size = cadence.chunkChars[chunkIdxRef.current % cadence.chunkChars.length] ?? 18;
			chunkIdxRef.current += 1;
			setFedLen((prev) => Math.min(fullText.length, prev + size));
		}, fedLen === 0 ? 120 : cadence.intervalMs);
		return () => clearTimeout(timer);
	}, [cadence, fedLen, fullText.length, paused]);

	const fedText = fullText.slice(0, fedLen);
	const progressPct = fullText.length > 0 ? Math.round((fedLen / fullText.length) * 100) : 100;

	return (
		<MarkdownFileOpenerContext.Provider value={setLastOpened}>
			<div className="flex min-h-0 flex-1 flex-col bg-page text-ink" data-streaming-preview="">
				<div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
					<div className="flex min-w-0 items-center gap-3">
						<h1 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">
							Streaming Playback
						</h1>
						<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-subtle tnum" data-stream-status="">
							{streaming ? <StatusGlyph mark="working" size={10} /> : <span className="size-1.5 rounded-full bg-green" />}
							<span>{paused ? "Paused" : streaming ? "Streaming" : "Settled"}</span>
							<span className="text-subtle/60">·</span>
							<span>{progressPct}%</span>
						</span>
						{lastOpened && (
							<span
								className="inline-flex min-w-0 shrink-0 items-center rounded-[4px] bg-soft px-2 py-0.5 font-mono text-[11px] text-blue"
								data-stream-opened=""
							>
								<span className="truncate">
									Open → {lastOpened.path.split("/").pop()}
									{lastOpened.line !== undefined ? `:${lastOpened.line}` : ""}
								</span>
							</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<div className="inline-flex items-center gap-0.5 rounded-[6px] bg-sidebar p-0.5" role="group" aria-label="Layout">
							{(
								[
									{ id: "compare", label: "Compare" },
									{ id: "smooth", label: "Smooth" },
								] as const
							).map((item) => (
								<button
									key={item.id}
									type="button"
									onClick={() => setViewMode(item.id)}
									aria-pressed={viewMode === item.id}
									className={cx(
										"inline-flex h-6 cursor-pointer items-center rounded-[4px] px-2 text-[11px] font-medium transition-colors",
										viewMode === item.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{item.label}
								</button>
							))}
						</div>
						<button
							type="button"
							onClick={() => setPaused((p) => !p)}
							disabled={!streaming}
							data-stream-pause=""
							className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] bg-soft px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							{paused ? "Resume" : "Pause"}
						</button>
						<button
							type="button"
							onClick={restart}
							data-stream-replay=""
							className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[6px] bg-ink px-2.5 text-[12px] font-medium text-page transition-opacity hover:opacity-90"
						>
							<Icon name="refresh" size={12} />
							<span>Replay</span>
						</button>
					</div>
				</div>

				<div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-sidebar/40 px-5 py-1.5">
					<div className="flex items-center gap-2">
						<span className="text-[11px] font-medium text-subtle">Cadence</span>
						<div className="inline-flex items-center gap-0.5 rounded-[6px] bg-sidebar p-0.5" role="group" aria-label="Network cadence">
							{CADENCES.map((item) => (
								<button
									key={item.id}
									type="button"
									onClick={() => setCadenceId(item.id)}
									aria-pressed={cadenceId === item.id}
									data-stream-cadence={item.id}
									className={cx(
										"inline-flex h-6 cursor-pointer items-center rounded-[4px] px-2 text-[11px] font-medium transition-colors",
										cadenceId === item.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{item.label}
								</button>
							))}
						</div>
					</div>
					<div className="flex items-center gap-2">
						<span className="text-[11px] font-medium text-subtle">Fixture</span>
						<div className="inline-flex items-center gap-0.5 rounded-[6px] bg-sidebar p-0.5" role="group" aria-label="Scenario">
							{SCENARIOS.map((item) => (
								<button
									key={item.id}
									type="button"
									onClick={() => setScenarioId(item.id)}
									aria-pressed={scenarioId === item.id}
									data-stream-scenario={item.id}
									className={cx(
										"inline-flex h-6 cursor-pointer items-center rounded-[4px] px-2 text-[11px] font-medium transition-colors",
										scenarioId === item.id ? "bg-page text-ink" : "text-subtle hover:text-ink",
									)}
								>
									{item.label}
								</button>
							))}
						</div>
					</div>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
					<div className={cx("mx-auto grid gap-5", viewMode === "compare" ? "max-w-[1280px] lg:grid-cols-2" : "max-w-[720px]")}>
						{viewMode === "compare" && (
							<section className="flex min-w-0 flex-col overflow-hidden rounded-[6px] border border-line bg-page" data-stream-pane="before">
								<header className="flex min-h-[34px] items-center justify-between border-b border-line bg-sidebar/70 px-3.5 py-1.5">
									<div className="flex items-center gap-2">
										<span className="rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[11px] text-subtle">Before</span>
										<span className="text-[12px] font-medium text-muted">Raw bursty chunks · 无语法自愈 · 独立底行光标</span>
									</div>
								</header>
								<div className="p-5 font-reading text-[14px] leading-[1.65] text-ink">
									{fedText ? (
										<>
											<Markdown text={fedText} />
											{streaming && (
												<span className="pika-stream-cursor mt-1 inline-block h-[1em] w-[1.5px] bg-ink/70" aria-hidden="true" />
											)}
										</>
									) : (
										<span className="font-sans text-[12px] text-subtle">Waiting for first chunk…</span>
									)}
								</div>
							</section>
						)}

						<section className="flex min-w-0 flex-col overflow-hidden rounded-[6px] border border-line bg-page" data-stream-pane="after">
							<header className="flex min-h-[34px] items-center justify-between border-b border-line bg-sidebar/70 px-3.5 py-1.5">
								<div className="flex items-center gap-2">
									<span className="rounded-[4px] bg-green-soft px-1.5 py-0.5 font-mono text-[11px] font-medium text-green">After</span>
									<span className="text-[12px] font-medium text-ink">Velocity EMA + 语法自愈 + 零跳行内联光标</span>
								</div>
							</header>
							<div className="p-5 font-reading text-[14px] leading-[1.65] text-ink">
								{!fedText && <span className="font-sans text-[12px] text-subtle">Waiting for first chunk…</span>}
								<StreamingMarkdown key={runId} text={fedText} streaming={streaming} showCursor={streaming && fedText.length > 0} />
							</div>
						</section>
					</div>
				</div>
			</div>
		</MarkdownFileOpenerContext.Provider>
	);
}
