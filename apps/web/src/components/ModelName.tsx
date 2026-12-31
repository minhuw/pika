/*!
 * The model marks are the makers' logos from Lobe Icons 1.101.0 (`@lobehub/icons-static-svg`,
 * https://github.com/lobehub/lobe-icons). They are trademarks of their owners; pika shows them only to say which
 * model ran a session.
 *
 * MIT License
 *
 * Copyright (c) 2023 LobeHub
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { type ReactNode, useId } from "react";
import { isModelLogoMaker, modelMaker as canonicalModelMaker, modelMakerOwner, type ModelMaker } from "../lib/modelMaker";
import { ModelLogo } from "./model-icons/registry";
import { cn } from "./ui";

export { type ModelMaker, modelMaker } from "../lib/modelMaker";

const GEMINI =
	"M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z";

/**
 * Each maker's mark on a 24-unit square, who makes the models, and the colour of their names: the maker's own colour
 * as a `--color-model-*` token, or ink for makers whose marks are black and white. `mono` draws the mark in the
 * current colour alone, for bullets.
 */
type MakerEntry = { maker: string; text: string; mark: (id: string, mono: boolean) => ReactNode };

const MAKERS: Partial<Record<ModelMaker, MakerEntry>> = {
	openai: {
		maker: "OpenAI",
		text: "text-ink/80",
		mark: () => (
			<path
				fillRule="evenodd"
				fill="currentColor"
				d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"
			/>
		),
	},
	claude: {
		maker: "Anthropic",
		text: "text-model-claude",
		mark: (_, mono) => (
			<path
				fill={mono ? "currentColor" : "#D97757"}
				d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
			/>
		),
	},
	gemini: {
		maker: "Google",
		text: "text-model-gemini",
		mark: (id, mono) =>
			mono ? (
				<path fill="currentColor" d={GEMINI} />
			) : (
				<>
					<defs>
						<linearGradient id={`${id}-green`} gradientUnits="userSpaceOnUse" x1="7" x2="11" y1="15.5" y2="12">
							<stop stopColor="#08B962" />
							<stop offset="1" stopColor="#08B962" stopOpacity="0" />
						</linearGradient>
						<linearGradient id={`${id}-red`} gradientUnits="userSpaceOnUse" x1="8" x2="11.5" y1="5.5" y2="11">
							<stop stopColor="#F94543" />
							<stop offset="1" stopColor="#F94543" stopOpacity="0" />
						</linearGradient>
						<linearGradient id={`${id}-yellow`} gradientUnits="userSpaceOnUse" x1="3.5" x2="17.5" y1="13.5" y2="12">
							<stop stopColor="#FABC12" />
							<stop offset=".46" stopColor="#FABC12" stopOpacity="0" />
						</linearGradient>
					</defs>
					<path fill="#3186FF" d={GEMINI} />
					<path fill={`url(#${id}-green)`} d={GEMINI} />
					<path fill={`url(#${id}-red)`} d={GEMINI} />
					<path fill={`url(#${id}-yellow)`} d={GEMINI} />
				</>
			),
	},
	grok: {
		maker: "xAI",
		text: "text-ink/80",
		mark: () => (
			<path
				fillRule="evenodd"
				fill="currentColor"
				d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"
			/>
		),
	},
	deepseek: {
		maker: "DeepSeek",
		text: "text-model-deepseek",
		mark: (_, mono) => (
			<path
				fill={mono ? "currentColor" : "#4D6BFE"}
				d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"
			/>
		),
	},
	kimi: {
		maker: "Moonshot AI",
		text: "text-ink/80",
		mark: (_, mono) => (
			<>
				<path
					fill={mono ? "currentColor" : "#1783FF"}
					d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z"
				/>
				<path
					fill="currentColor"
					d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"
				/>
			</>
		),
	},
	zai: {
		maker: "Z.ai",
		text: "text-ink/80",
		mark: () => (
			<path
				fillRule="evenodd"
				fill="currentColor"
				d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"
			/>
		),
	},
};

const MAKER_TEXT_CLASS: Partial<Record<ModelMaker, string>> = {
	claude: "text-model-claude",
	gemini: "text-model-gemini",
	deepseek: "text-model-deepseek",
	openai: "text-ink/80",
	grok: "text-ink/80",
	kimi: "text-ink/80",
	zai: "text-ink/80",
	qwen: "text-model-qwen",
	minimax: "text-model-minimax",
	mistral: "text-model-mistral",
};

/** Whether a model has a mark `ModelMark` can draw (the core Lobe marks or the official 25-maker registry). */
export function hasModelMark(model: string): boolean {
	const known = canonicalModelMaker(model);
	return Boolean(known && (MAKERS[known] || isModelLogoMaker(known)));
}

/** The class that sets a model's name in its maker's colour, or undefined for a model pika doesn't know. */
export function modelTextClass(model: string): string | undefined {
	const known = canonicalModelMaker(model);
	if (!known) return undefined;
	return MAKER_TEXT_CLASS[known] ?? (isModelLogoMaker(known) ? "text-ink/80" : undefined);
}

/**
 * A model's name with its maker's mark after it, the name in the maker's colour. The name truncates first, so the mark
 * stays; phones, where only a letter or two of the name would fit, keep only the mark and leave the name to assistive
 * technology, unless `keepName` says the name has room. A model pika doesn't know is plain text.
 */
export function ModelName({ model, keepName = false, className }: { model: string; keepName?: boolean; className?: string }) {
	// Gradient ids must be unique on the page and plain enough for `url(#…)`.
	const id = `model-${useId().replace(/[^\w-]/g, "")}`;
	const known = canonicalModelMaker(model);
	const entry = known ? MAKERS[known] : undefined;
	const logo = known && isModelLogoMaker(known) ? known : undefined;
	if (!known || (!entry && !logo)) return <span className={cn("min-w-0 shrink truncate", className)}>{model}</span>;
	const maker = entry?.maker ?? modelMakerOwner(known);
	const text = MAKER_TEXT_CLASS[known] ?? entry?.text ?? "text-ink/80";
	return (
		<span className={cn("flex min-w-0 shrink items-center gap-1", text, className)} title={`${model}, by ${maker}`}>
			<span className={cn("min-w-0 truncate", !keepName && "max-sm:sr-only")}>{model}</span>
			{entry ? (
				<svg viewBox="0 0 24 24" width="12" height="12" className="shrink-0" aria-hidden="true" data-model-mark={known}>
					{entry.mark(id, false)}
				</svg>
			) : (
				<span className="inline-flex shrink-0 items-center" data-model-mark={known}>
					<ModelLogo maker={logo!} dim={12} />
				</span>
			)}
		</span>
	);
}

/**
 * A maker's mark alone, such as in a model call's bullet: in the maker's colours, or with `mono` in the current colour.
 * Nothing for a model pika doesn't know.
 */
export function ModelMark({ model, size, mono = false, className }: { model: string; size: number; mono?: boolean; className?: string }) {
	const id = `mark-${useId().replace(/[^\w-]/g, "")}`;
	const known = canonicalModelMaker(model);
	if (!known) return null;
	const entry = MAKERS[known];
	if (entry) {
		return (
			<svg viewBox="0 0 24 24" width={size} height={size} className={className} aria-hidden="true" data-model-mark={known}>
				{entry.mark(id, mono)}
			</svg>
		);
	}
	if (!isModelLogoMaker(known)) return null;
	return (
		<span className={cn("inline-flex shrink-0 items-center", mono && "text-ink", className)} data-model-mark={known}>
			<ModelLogo maker={known} dim={size} />
		</span>
	);
}
