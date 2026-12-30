import {
	Activity,
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUpToLine,
	Bell,
	Bookmark,
	Calendar,
	ChartColumn,
	Check,
	ChevronDown,
	ChevronRight,
	CircleCheck,
	ClipboardPaste,
	Clock,
	Code,
	Command,
	Copy,
	CornerDownRight,
	Cpu,
	DollarSign,
	Download,
	ExternalLink,
	Eye,
	FileText,
	Folder,
	FoldVertical,
	GitBranch,
	GitFork,
	Globe,
	Info,
	Keyboard,
	KeyRound,
	Laptop,
	Layers,
	Link,
	List,
	Lock,
	LogIn,
	LogOut,
	type LucideIcon,
	MessageSquare,
	MessageSquarePlus,
	Monitor,
	Moon,
	Palette,
	PanelLeft,
	Pencil,
	PencilLine,
	Play,
	Plug,
	Plus,
	RefreshCw,
	Reply,
	RotateCcw,
	Scissors,
	Search,
	Server,
	Shield,
	Slash,
	SlidersHorizontal,
	Sparkles,
	Square,
	Star,
	Sun,
	Swords,
	Tablet,
	Tag,
	Terminal,
	Trash2,
	TriangleAlert,
	Upload,
	User,
	Users,
	Wifi,
	Wrench,
	X,
} from "lucide-react";
import type { SVGProps } from "react";

export type IconProps = SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number };

/** The stroke of every icon, for call sites that do not use `uiIcon` yet. */
export const UI_ICON_STROKE = 1.5;

/** The two icon sizes: 16 px for navigation rows and buttons of a bar; 14 px beside text, in a chip, and for states. */
export type UiIconSize = 14 | 16;

/** Props of a Lucide icon at one of the two sizes, with one stroke that falls on whole pixels at 2x. */
export function uiIcon(size: UiIconSize = 16) {
	return { size, strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true } as const;
}

function fromLucide(Glyph: LucideIcon, defaults?: { fill?: string; strokeWidth?: number }) {
	return function WrappedLucideIcon({ size = 16, strokeWidth = defaults?.strokeWidth ?? UI_ICON_STROKE, ...props }: IconProps) {
		return (
			<Glyph
				size={size}
				strokeWidth={strokeWidth}
				absoluteStrokeWidth
				aria-hidden="true"
				{...(defaults?.fill ? { fill: defaults.fill } : {})}
				{...props}
			/>
		);
	};
}

export const Icons = {
	settings: fromLucide(SlidersHorizontal),
	sessions: fromLucide(List),
	statistics: fromLucide(ChartColumn),
	herder: fromLucide(GitFork),
	arena: fromLucide(Swords),
	search: fromLucide(Search),
	device: fromLucide(Monitor),
	key: fromLucide(KeyRound),
	folder: fromLucide(Folder),
	path: fromLucide(Slash),
	clock: fromLucide(Clock),
	calendar: fromLucide(Calendar),
	tokens: fromLucide(Layers),
	cost: fromLucide(DollarSign),
	model: fromLucide(Cpu),
	parent: fromLucide(ArrowUpToLine),
	children: fromLucide(CornerDownRight),
	sun: fromLucide(Sun),
	moon: fromLucide(Moon),
	sidebar: fromLucide(PanelLeft),
	terminal: fromLucide(Terminal),
	file: fromLucide(FileText),
	pencil: fromLucide(Pencil),
	globe: fromLucide(Globe),
	agent: fromLucide(User),
	code: fromLucide(Code),
	tool: fromLucide(Wrench),
	alert: fromLucide(TriangleAlert),
	info: fromLucide(Info),
	compress: fromLucide(FoldVertical),
	branch: fromLucide(GitBranch),
	tag: fromLucide(Tag),
	external: fromLucide(ExternalLink),
	// GitHub's mark (Octicons `mark-github`), filled rather than stroked.
	github: ({ size = 16, ...props }: IconProps) => (
		<svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true" {...props}>
			<path d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A8 8 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
		</svg>
	),
	signOut: fromLucide(LogOut),
	download: fromLucide(Download),
	upload: fromLucide(Upload),
	eye: fromLucide(Eye),
	user: fromLucide(User),
	pulse: fromLucide(Activity),
	message: fromLucide(MessageSquare),
	chatPlus: fromLucide(MessageSquarePlus),
	cut: fromLucide(Scissors),
	paste: fromLucide(ClipboardPaste),
	command: fromLucide(Command),
	plug: fromLucide(Plug),
	plus: fromLucide(Plus),
	close: fromLucide(X),
	copy: fromLucide(Copy),
	check: fromLucide(Check),
	memory: fromLucide(Bookmark),
	sparkle: fromLucide(Sparkles),
	reply: fromLucide(Reply),
	edit: fromLucide(PencilLine),
	users: fromLucide(Users),
	arrowLeft: fromLucide(ArrowLeft),
	arrowDown: fromLucide(ArrowDown),
	trash: fromLucide(Trash2),
	lock: fromLucide(Lock),
	shield: fromLucide(Shield),
	bell: fromLucide(Bell),
	star: fromLucide(Star),
	starFill: fromLucide(Star, { fill: "currentColor" }),
	refresh: fromLucide(RefreshCw),
	rotateCcw: fromLucide(RotateCcw),
	chevronRight: fromLucide(ChevronRight),
	chevronDown: fromLucide(ChevronDown),
	server: fromLucide(Server),
	keyboard: fromLucide(Keyboard),
	laptop: fromLucide(Laptop),
	tablet: fromLucide(Tablet),
	logIn: fromLucide(LogIn),
	link: fromLucide(Link),
	wifi: fromLucide(Wifi),
	play: fromLucide(Play),
	square: fromLucide(Square),
	checkCircle: fromLucide(CircleCheck),
	arrowRight: fromLucide(ArrowRight),
	appearance: fromLucide(Palette),
};

export type IconName = keyof typeof Icons;

export function Icon({ name, ...props }: IconProps & { name: IconName }) {
	const Component = Icons[name];
	return <Component {...props} />;
}

/**
 * The pika logo, inlined so it renders under any base path. The source of truth is
 * assets/pika-icon.svg; keep these shapes in step with it.
 */
export function PikaLogo({ size = 20, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 1254 1254" aria-hidden="true" data-pika-logo="" {...props}>
			<path
				fill="#F9856D"
				d="M397 449 323 376C273 327 271 269 303 222 331 180 376 154 426 154 471 154 508 173 540 205L688 361C580 362 480 397 397 449Z"
			/>
			<path
				fill="#4D90C2"
				d="M596 261C601 218 630 187 667 178 730 160 783 190 817 245 844 288 857 338 854 389 968 427 1044 502 1044 601 1044 724 943 823 793 823H474V1044Q474 1110 409 1110H278Q212 1110 212 1044V779C212 648 272 538 397 449 480 397 580 362 688 361Z"
			/>
			<path fill="#FCC64D" d="M474 758H604C708 758 789 840 789 940V983Q789 1047 725 1047H474Z" />
			<circle fill="#FFFFFF" cx="847" cy="570" r="54" />
		</svg>
	);
}
