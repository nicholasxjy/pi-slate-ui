import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getPackageDir, type ExtensionContext, type UIPromptKind } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, stripTerminalSequences, truncateToWidth, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { titleText, type ToolActivity } from "./tool-activity.ts";

const COALESCE_MS = 100;
const MIN_DWELL_MS = 250;
const SUMMARY_HOLD_MS = 500;
const MAX_TITLE_WIDTH = 80;
const SOFT_TAB_WIDTH = 36;
const PRIMARY_ACTION_BUDGET = 20;
const PRIMARY_CONTEXT_BUDGET = 14;
const SEP = " · ";

export type TerminalTitleLayout = "action-first" | "context-first" | "action-only";
export type TerminalTitlePersistOutcome = "all" | "attention" | "none";
export type TerminalTitleGlyphs = "unicode" | "attention" | "none";
export type CompactionReason = "manual" | "threshold" | "overflow";

export interface TerminalTitleConfig {
	enabled: boolean;
	layout: TerminalTitleLayout;
	persistOutcome: TerminalTitlePersistOutcome;
	glyphs: TerminalTitleGlyphs;
}

export type TitleStateKind =
	| "blocked"
	| "compacting"
	| "thinking"
	| "summary"
	| "phase"
	| "working"
	| "done"
	| "error"
	| "aborted"
	| "truncated";

export interface TitleState {
	kind: TitleStateKind;
	text: string;
}

type Outcome = "done" | "error" | "aborted" | "truncated";
type TitleTerminal = Pick<Terminal, "setTitle">;

const DEFAULT_CONFIG: TerminalTitleConfig = {
	enabled: true,
	layout: "action-first",
	persistOutcome: "all",
	glyphs: "unicode",
};

const LAYOUTS = new Set<TerminalTitleLayout>(["action-first", "context-first", "action-only"]);
const PERSIST_OUTCOMES = new Set<TerminalTitlePersistOutcome>(["all", "attention", "none"]);
const GLYPHS = new Set<TerminalTitleGlyphs>(["unicode", "attention", "none"]);

export function parseTerminalTitleConfig(raw: unknown): TerminalTitleConfig {
	if (raw === false) return { ...DEFAULT_CONFIG, enabled: false };
	if (raw === true || raw === undefined) return { ...DEFAULT_CONFIG };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...DEFAULT_CONFIG };
	const obj = raw as Record<string, unknown>;
	return {
		enabled: obj.enabled === false ? false : true,
		layout: typeof obj.layout === "string" && LAYOUTS.has(obj.layout as TerminalTitleLayout)
			? obj.layout as TerminalTitleLayout
			: DEFAULT_CONFIG.layout,
		persistOutcome: typeof obj.persistOutcome === "string" && PERSIST_OUTCOMES.has(obj.persistOutcome as TerminalTitlePersistOutcome)
			? obj.persistOutcome as TerminalTitlePersistOutcome
			: DEFAULT_CONFIG.persistOutcome,
		glyphs: typeof obj.glyphs === "string" && GLYPHS.has(obj.glyphs as TerminalTitleGlyphs)
			? obj.glyphs as TerminalTitleGlyphs
			: DEFAULT_CONFIG.glyphs,
	};
}

function glyphFor(kind: TitleStateKind, mode: TerminalTitleGlyphs): string {
	if (mode === "none") return "";
	if (mode === "attention") {
		switch (kind) {
			case "blocked": return "◆";
			case "error":
			case "truncated": return "✗";
			case "aborted": return "⊘";
			default: return "";
		}
	}
	switch (kind) {
		case "blocked": return "◆";
		case "compacting": return "↻";
		case "thinking": return "◇";
		case "summary":
		case "phase":
		case "working": return "●";
		case "done": return "✓";
		case "error":
		case "truncated": return "✗";
		case "aborted": return "⊘";
	}
}

function clip(text: string, width: number): string {
	return stripTerminalSequences(truncateToWidth(text, width, "…"));
}

export function formatTerminalTitle(state: TitleState, anchor: string, config: TerminalTitleConfig): string {
	const glyph = glyphFor(state.kind, config.glyphs);
	const prefix = glyph ? `${glyph} ` : "";
	if (config.layout === "action-only" || !anchor) {
		return clip(prefix + state.text, MAX_TITLE_WIDTH);
	}
	let primary: string;
	let secondary: string;
	let primaryBudget: number;
	if (config.layout === "context-first") {
		primary = anchor;
		secondary = state.text;
		primaryBudget = PRIMARY_CONTEXT_BUDGET;
	} else {
		primary = state.text;
		secondary = anchor;
		primaryBudget = PRIMARY_ACTION_BUDGET;
	}
	let full = `${prefix}${primary}${SEP}${secondary}`;
	if (visibleWidth(full) > SOFT_TAB_WIDTH && visibleWidth(primary) > primaryBudget) {
		primary = clip(primary, primaryBudget);
		full = `${prefix}${primary}${SEP}${secondary}`;
	}
	return clip(full, MAX_TITLE_WIDTH);
}

const DA_REPLY = /^\x1b\[[?>][\d;]*c$/;
const CPR_REPLY = /^\x1b\[\d+;\d+R$/;
const WINDOW_SIZE_REPLY = /^\x1b\[[468];[\d;]*t$/;
const SGR_MOUSE = /^\x1b\[<(\d+);\d+;\d+([Mm])$/;

export function isUserInteractionInput(data: string): boolean {
	if (!data) return false;
	if (isKeyRelease(data)) return false;
	if (data === "\x1b[I" || data === "\x1b[O") return false;
	if (data.startsWith("\x1b]")) return false;
	if (DA_REPLY.test(data) || CPR_REPLY.test(data) || WINDOW_SIZE_REPLY.test(data)) return false;
	const mouse = SGR_MOUSE.exec(data);
	if (mouse) {
		const code = Number(mouse[1]);
		if (mouse[2] === "m" || (code & 32) !== 0) return false;
	}
	return true;
}

// Pi exports getPackageDir but not APP_TITLE. Mirror its piConfig.name fallback.
export function readAppTitle(packageDir = getPackageDir()): string {
	try {
		const manifest = readFileSync(join(packageDir, "package.json"), "utf8").replace(/^\uFEFF/, "");
		const name = JSON.parse(manifest)?.piConfig?.name;
		if (typeof name === "string" && name) return name;
	} catch {
		// A standalone installation may have no readable manifest.
	}
	return "π";
}

function promptLabel(kind: UIPromptKind): string {
	switch (kind) {
		case "confirm": return "Confirm";
		case "select": return "Select";
		case "input":
		case "editor": return "Input";
		case "custom": return "Waiting";
	}
}

function isUrgent(kind: TitleStateKind): boolean {
	return kind === "blocked" || kind === "done" || kind === "error" || kind === "aborted" || kind === "truncated";
}

let appTitle: string | undefined;

export interface TerminalTitleOptions {
	prefix?: string;
	config?: Partial<TerminalTitleConfig>;
}

export function createTerminalTitle(
	ctx: Pick<ExtensionContext, "ui" | "sessionManager">,
	options?: TerminalTitleOptions | string,
) {
	const prefix = typeof options === "string" ? options : (options?.prefix ?? (appTitle ??= readAppTitle()));
	const config: TerminalTitleConfig = typeof options === "object" && options?.config
		? { ...DEFAULT_CONFIG, ...options.config }
		: { ...DEFAULT_CONFIG };

	let running = false;
	let thinking = false;
	let compacting = false;
	let blocked: UIPromptKind | undefined;
	let activity: { phase?: string; summary?: string } = {};
	let runOutcome: Outcome = "done";
	let resting: Outcome | undefined;

	let timer: ReturnType<typeof setTimeout> | undefined;
	let coalesceUntil: number | undefined;
	let requested: TitleState | undefined;
	let shown: { state: TitleState; text: string } | undefined;
	let shownSince = -Infinity;
	let summarySince = -Infinity;

	let attachedTerminal: TitleTerminal | undefined;
	let guard: { terminal: TitleTerminal; release: () => void } | undefined;
	let writing = false;
	let externalOverride = false;

	function anchor(): string {
		const sessionName = titleText(ctx.sessionManager.getSessionName() ?? "");
		if (sessionName) return sessionName;
		return titleText(basename(ctx.sessionManager.getCwd()));
	}

	function nativeTitle(): string {
		const name = ctx.sessionManager.getSessionName();
		const cwd = basename(ctx.sessionManager.getCwd());
		return name ? `${prefix} - ${name} - ${cwd}` : `${prefix} - ${cwd}`;
	}

	function releaseGuard() {
		guard?.release();
		guard = undefined;
		externalOverride = false;
	}

	// Pi writes its native title after binding extensions, on rename, and after
	// the Windows package check. These writes can precede or omit session events.
	function ensureGuard() {
		const terminal = attachedTerminal;
		if (!terminal || guard?.terminal === terminal) return;
		releaseGuard();
		const original = terminal.setTitle;
		function setTitle(this: TitleTerminal, title: string) {
			if (writing) {
				externalOverride = false;
				original.call(this, title);
				return;
			}
			if (shown) {
				if (title === nativeTitle()) {
					if (!externalOverride) return;
					externalOverride = false;
					original.call(this, shown.text);
					return;
				}
				externalOverride = true;
				original.call(this, title);
				return;
			}
			original.call(this, title);
		}
		terminal.setTitle = setTitle;
		guard = {
			terminal,
			release() {
				if (terminal.setTitle === setTitle) terminal.setTitle = original;
			},
		};
	}

	function attachTerminal(terminal: TitleTerminal) {
		if (attachedTerminal === terminal) return;
		if (guard && guard.terminal !== terminal) releaseGuard();
		attachedTerminal = terminal;
		if (shown) ensureGuard();
	}

	function emit(text: string) {
		writing = true;
		try {
			ctx.ui.setTitle(text);
		} finally {
			writing = false;
		}
	}

	function resolveState(): TitleState | undefined {
		if (blocked) return { kind: "blocked", text: promptLabel(blocked) };
		if (compacting) return { kind: "compacting", text: "Compacting" };
		if (running) {
			if (thinking) return { kind: "thinking", text: "Thinking" };
			if (activity.summary) return { kind: "summary", text: activity.summary };
			if (activity.phase) return { kind: "phase", text: titleText(activity.phase) || "Working" };
			return { kind: "working", text: "Working" };
		}
		if (resting === "error") return { kind: "error", text: "Error" };
		if (resting === "truncated") return { kind: "truncated", text: "Truncated" };
		if (resting === "aborted") return { kind: "aborted", text: "Interrupted" };
		if (resting === "done") return { kind: "done", text: "Done" };
		return undefined;
	}

	function show(next: TitleState) {
		clearTimeout(timer);
		timer = undefined;
		coalesceUntil = undefined;
		const formatted = formatTerminalTitle(next, anchor(), config);
		const changed = formatted !== shown?.text;
		const now = performance.now();
		if (next.kind !== "summary") summarySince = -Infinity;
		else if (changed || shown?.state.kind !== "summary") summarySince = now;
		if (changed || shown?.state.kind !== next.kind) shownSince = now;
		shown = { state: next, text: formatted };
		ensureGuard();
		if (changed || externalOverride) emit(formatted);
	}

	function shouldPersist(outcome: Outcome): boolean {
		if (config.persistOutcome === "all") return true;
		if (config.persistOutcome === "attention") return outcome !== "done";
		return false;
	}

	function clearTimersAndTiming() {
		clearTimeout(timer);
		timer = undefined;
		coalesceUntil = undefined;
		requested = undefined;
		summarySince = -Infinity;
		shownSince = -Infinity;
	}

	function restore() {
		releaseGuard();
		clearTimersAndTiming();
		resting = undefined;
		if (!shown) return;
		shown = undefined;
		emit(nativeTitle());
	}

	function sync(immediate = false) {
		const next = resolveState();
		if (!next) {
			restore();
			return;
		}
		if (requested && next.kind === requested.kind && next.text === requested.text && !immediate) return;
		requested = next;
		clearTimeout(timer);
		timer = undefined;
		const now = performance.now();
		if (immediate || isUrgent(next.kind) || shown?.state.kind === "blocked") {
			show(next);
			return;
		}
		if (!shown && next.kind === "summary") {
			show(next);
			return;
		}
		if (shown && formatTerminalTitle(next, anchor(), config) === shown.text) {
			show(next);
			return;
		}
		if (next.kind === "summary" && shown?.state.kind === "summary" && now - shownSince >= MIN_DWELL_MS) {
			show(next);
			return;
		}
		coalesceUntil ??= now + COALESCE_MS;
		let due = coalesceUntil;
		if (next.kind === "working") due = Math.max(due, summarySince + SUMMARY_HOLD_MS);
		if (shown && !isUrgent(shown.state.kind)) due = Math.max(due, shownSince + MIN_DWELL_MS);
		if (now >= due) {
			show(next);
			return;
		}
		timer = setTimeout(() => show(next), due - now);
		timer.unref();
	}

	function onAgentStart() {
		running = true;
		resting = undefined;
		runOutcome = "done";
		sync();
	}

	function onAssistantMessageEnd(stopReason?: string) {
		if (!running) return;
		if (stopReason === "error") runOutcome = "error";
		else if (stopReason === "aborted") runOutcome = "aborted";
		else if (stopReason === "length") runOutcome = "truncated";
		else runOutcome = "done";
	}

	function onAgentSettled(aborted: boolean) {
		running = false;
		thinking = false;
		activity = {};
		const outcome: Outcome = aborted ? "aborted" : runOutcome;
		resting = shouldPersist(outcome) ? outcome : undefined;
		sync(true);
	}

	function updateActivity(next: Pick<ToolActivity, "phase" | "summary"> & { thinking?: boolean }) {
		activity = { phase: next.phase, summary: next.summary };
		if (next.thinking !== undefined) thinking = next.thinking;
		if (running) sync();
	}

	function onPromptStart(prompt: { kind: UIPromptKind; title?: string }) {
		blocked = prompt.kind;
		sync(true);
	}

	function onPromptEnd() {
		if (!blocked) return;
		blocked = undefined;
		sync(true);
	}

	function onCompactionStart() {
		compacting = true;
		resting = undefined;
		sync();
	}

	function onCompactionEnd(result: { reason: CompactionReason; aborted: boolean; error?: boolean }) {
		compacting = false;
		if (running) {
			if (result.aborted) runOutcome = "aborted";
			else if (result.error) runOutcome = "error";
		} else if (result.reason === "manual") {
			const outcome: Outcome = result.aborted ? "aborted" : result.error ? "error" : "done";
			resting = shouldPersist(outcome) ? outcome : undefined;
		}
		sync(true);
	}

	function acknowledge() {
		if (!resting) return;
		resting = undefined;
		sync(true);
	}

	function onSessionInfoChanged() {
		if (!shown) return;
		const formatted = formatTerminalTitle(shown.state, anchor(), config);
		if (formatted !== shown.text) {
			shown = { state: shown.state, text: formatted };
			emit(formatted);
		} else if (!guard) {
			// Before the TUI mounts, a delayed rename must not clear our restoration state.
			emit(shown.text);
		}
	}

	function resetForSessionSwitch() {
		releaseGuard();
		clearTimersAndTiming();
		running = false;
		thinking = false;
		compacting = false;
		blocked = undefined;
		activity = {};
		runOutcome = "done";
		resting = undefined;
		shown = undefined;
	}

	function dispose() {
		restore();
		running = false;
		thinking = false;
		compacting = false;
		blocked = undefined;
		activity = {};
		runOutcome = "done";
		attachedTerminal = undefined;
	}

	return {
		attachTerminal,
		guardTerminal: attachTerminal,
		onAgentStart,
		onAssistantMessageEnd,
		onAgentSettled,
		updateActivity,
		onPromptStart,
		onPromptEnd,
		onCompactionStart,
		onCompactionEnd,
		acknowledge,
		onSessionInfoChanged,
		restore,
		resetForSessionSwitch,
		dispose,
	};
}
