import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getPackageDir, type ExtensionContext, type UIPromptKind } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, stripTerminalSequences, truncateToWidth, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { titleText, type ToolActivity } from "./tool-activity.ts";

const COALESCE_MS = 100;
const MIN_PHASE_DWELL_MS = 250;
const MIN_TASK_DWELL_MS = 3000;
const GLYPH_DWELL_MS = 400;
const MAX_TITLE_WIDTH = 80;
const SOFT_TAB_WIDTH = 44;
const PRIMARY_ACTION_BUDGET = 28;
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

function condenseTitleText(text: string, budget: number): string {
	if (visibleWidth(text) <= budget) return text;
	const clause = text
		.split(/(?:[，；;]|,\s*and\s+|\s+and\s+|\s*并(?=[核检查验测确补对修写跑更保读打]))/u)[0]
		?.replace(/[,，、；;:：]+$/u, "")
		.trim();
	if (clause && visibleWidth(clause) >= 8 && visibleWidth(clause) <= budget + 4) {
		return clip(clause, budget);
	}
	return clip(text, budget);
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
		primary = config.layout === "action-first"
			? condenseTitleText(primary, primaryBudget)
			: clip(primary, primaryBudget);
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
	type TaskSource = "summary" | "thinking" | "group";
	let latchedTask: { text: string; source: TaskSource } | undefined;
	let activity: { phase?: string; summary?: string; group?: string } = {};
	let runOutcome: Outcome = "done";
	let resting: Outcome | undefined;

	let timer: ReturnType<typeof setTimeout> | undefined;
	let glyphTimer: ReturnType<typeof setTimeout> | undefined;
	let coalesceUntil: number | undefined;
	let requested: TitleState | undefined;
	let shown: {
		state: TitleState;
		text: string;
		isTask: boolean;
		source?: TaskSource;
		since: number;
		glyphSince: number;
		labelSince: number;
	} | undefined;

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
					const updated = formatTerminalTitle(shown.state, anchor(), config);
					const anchorChanged = updated !== shown.text;
					if (!externalOverride && !anchorChanged) return;
					externalOverride = false;
					if (anchorChanged) shown = { ...shown, text: updated };
					original.call(this, updated);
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

	function latchTask(text: string | undefined, source: TaskSource) {
		const clean = text ? titleText(text) : "";
		if (!clean) return;
		if (source === "summary") {
			latchedTask = { text: clean, source };
			return;
		}
		if (source === "thinking") {
			if (!latchedTask || latchedTask.source !== "summary") {
				latchedTask = { text: clean, source };
			}
			return;
		}
		if (!latchedTask || latchedTask.source === "group") {
			latchedTask = { text: clean, source };
		}
	}

	function resolveState(): { state: TitleState; isTask: boolean; source?: TaskSource } | undefined {
		if (blocked) return { state: { kind: "blocked", text: promptLabel(blocked) }, isTask: false };
		if (compacting) return { state: { kind: "compacting", text: "Compacting" }, isTask: false };
		if (running) {
			if (latchedTask && (latchedTask.source === "summary" || latchedTask.source === "thinking")) {
				return {
					state: { kind: thinking ? "thinking" : "summary", text: latchedTask.text },
					isTask: true,
					source: latchedTask.source,
				};
			}
			if (!thinking && activity.phase) {
				return { state: { kind: "phase", text: titleText(activity.phase) || "Working" }, isTask: false };
			}
			if (latchedTask) {
				return {
					state: { kind: thinking ? "thinking" : "phase", text: latchedTask.text },
					isTask: false,
					source: latchedTask.source,
				};
			}
			if (thinking) return { state: { kind: "thinking", text: "Thinking" }, isTask: false };
			return { state: { kind: "working", text: "Working" }, isTask: false };
		}
		if (resting === "error") return { state: { kind: "error", text: "Error" }, isTask: false };
		if (resting === "truncated") return { state: { kind: "truncated", text: "Truncated" }, isTask: false };
		if (resting === "aborted") return { state: { kind: "aborted", text: "Interrupted" }, isTask: false };
		if (resting === "done") return { state: { kind: "done", text: "Done" }, isTask: false };
		return undefined;
	}

	function show(
		next: TitleState,
		nextIsTask: boolean,
		nextSource?: TaskSource,
		options?: { keepPendingText?: boolean; keepPendingGlyph?: boolean },
	) {
		if (!options?.keepPendingGlyph) {
			clearTimeout(glyphTimer);
			glyphTimer = undefined;
		}
		if (!options?.keepPendingText) {
			clearTimeout(timer);
			timer = undefined;
			coalesceUntil = undefined;
		}
		const formatted = formatTerminalTitle(next, anchor(), config);
		const changed = formatted !== shown?.text;
		const kindChanged = !shown || shown.state.kind !== next.kind;
		const labelChanged = !shown || shown.state.text !== next.text;
		const now = performance.now();
		const since = (!shown || changed || kindChanged) ? now : shown.since;
		const glyphSince = (!shown || kindChanged) ? now : shown.glyphSince;
		const labelSince = (!shown || labelChanged) ? now : shown.labelSince;
		shown = { state: next, text: formatted, isTask: nextIsTask, source: nextSource, since, glyphSince, labelSince };
		ensureGuard();
		if (changed || externalOverride) emit(formatted);
	}

	function flushScheduled() {
		timer = undefined;
		clearTimeout(glyphTimer);
		glyphTimer = undefined;
		const current = resolveState();
		if (!current) {
			restore();
			return;
		}
		requested = current.state;
		show(current.state, current.isTask, current.source);
	}

	function reconcileTask(
		resolved: { state: TitleState; isTask: boolean; source?: TaskSource },
		now: number,
	) {
		if (!shown || !shown.isTask || !resolved.isTask) return;
		const next = resolved.state;
		const textDiff = shown.state.text !== next.text;
		const glyphDiff = shown.state.kind !== next.kind;
		if (textDiff) coalesceUntil ??= now + COALESCE_MS;
		const textDue = textDiff ? Math.max(coalesceUntil!, shown.labelSince + MIN_TASK_DWELL_MS) : now;
		const glyphDue = glyphDiff ? shown.glyphSince + GLYPH_DWELL_MS : now;
		const canChangeText = textDiff && now >= textDue;
		const canChangeGlyph = glyphDiff && now >= glyphDue;
		if (canChangeText || canChangeGlyph) {
			const emitKind = canChangeGlyph ? next.kind : shown.state.kind;
			const emitText = canChangeText ? next.text : shown.state.text;
			const emitSource = canChangeText ? resolved.source : shown.source;
			const stillPendingText = textDiff && !canChangeText;
			const stillPendingGlyph = glyphDiff && !canChangeGlyph;
			show(
				{ kind: emitKind, text: emitText },
				true,
				emitSource,
				{ keepPendingText: stillPendingText, keepPendingGlyph: stillPendingGlyph },
			);
			if (canChangeText) coalesceUntil = undefined;
		}
		const remText = shown.state.text !== next.text;
		const remGlyph = shown.state.kind !== next.kind;
		if (!remText) {
			clearTimeout(timer);
			timer = undefined;
		} else if (!timer) {
			timer = setTimeout(onTextTimer, Math.max(0, textDue - now));
			timer.unref();
		}
		if (!remGlyph) {
			clearTimeout(glyphTimer);
			glyphTimer = undefined;
		} else if (!glyphTimer) {
			glyphTimer = setTimeout(onGlyphTimer, Math.max(0, glyphDue - now));
			glyphTimer.unref();
		}
	}

	function flushTask() {
		const current = resolveState();
		if (!current) {
			restore();
			return;
		}
		if (isUrgent(current.state.kind) || !shown || !current.isTask || !shown.isTask) {
			requested = current.state;
			show(current.state, current.isTask, current.source);
			return;
		}
		reconcileTask(current, performance.now());
	}

	function onTextTimer() {
		timer = undefined;
		flushTask();
	}

	function onGlyphTimer() {
		glyphTimer = undefined;
		flushTask();
	}

	function shouldPersist(outcome: Outcome): boolean {
		if (config.persistOutcome === "all") return true;
		if (config.persistOutcome === "attention") return outcome !== "done";
		return false;
	}

	function clearTimersAndTiming() {
		clearTimeout(timer);
		timer = undefined;
		clearTimeout(glyphTimer);
		glyphTimer = undefined;
		coalesceUntil = undefined;
		requested = undefined;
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
		const resolved = resolveState();
		if (!resolved) {
			restore();
			return;
		}
		const { state: next, isTask: nextIsTask, source: nextSource } = resolved;
		if (requested && next.kind === requested.kind && next.text === requested.text && !immediate) return;
		requested = next;
		clearTimeout(timer);
		timer = undefined;
		clearTimeout(glyphTimer);
		glyphTimer = undefined;
		const now = performance.now();
		const formatted = formatTerminalTitle(next, anchor(), config);
		if (
			immediate
			|| isUrgent(next.kind)
			|| shown?.state.kind === "blocked"
			|| (shown && formatted === shown.text && shown.source === nextSource && shown.state.kind === next.kind)
			|| (nextIsTask && (!shown || !shown.isTask))
		) {
			show(next, nextIsTask, nextSource);
			return;
		}
		if (shown?.isTask && nextIsTask) {
			reconcileTask(resolved, now);
			return;
		}
		if (shown && shown.state.text === next.text && shown.state.kind !== next.kind) {
			const due = shown.glyphSince + GLYPH_DWELL_MS;
			if (now >= due) {
				show(next, nextIsTask, nextSource);
				return;
			}
			glyphTimer = setTimeout(flushScheduled, due - now);
			glyphTimer.unref();
			return;
		}
		coalesceUntil ??= now + COALESCE_MS;
		let due = coalesceUntil;
		if (shown && !isUrgent(shown.state.kind)) due = Math.max(due, shown.since + MIN_PHASE_DWELL_MS);
		if (now >= due) {
			show(next, nextIsTask, nextSource);
			return;
		}
		timer = setTimeout(flushScheduled, due - now);
		timer.unref();
	}

	function onAgentStart() {
		running = true;
		latchedTask = undefined;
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
		latchedTask = undefined;
		activity = {};
		const outcome: Outcome = aborted ? "aborted" : runOutcome;
		resting = shouldPersist(outcome) ? outcome : undefined;
		sync(true);
	}

	function updateActivity(next: Pick<ToolActivity, "phase" | "summary"> & { group?: string; thinking?: boolean }) {
		activity = { phase: next.phase, summary: next.summary, group: next.group };
		if (next.thinking !== undefined) thinking = next.thinking;
		if (running) {
			if (next.summary) latchTask(next.summary, "summary");
			else if (next.group) latchTask(next.group, "group");
			sync();
		}
	}

	function onThinkingHeading(heading: string) {
		if (!running) return;
		latchTask(heading, "thinking");
		sync();
	}

	function needsThinkingHeading(): boolean {
		return running && (!latchedTask || latchedTask.source !== "summary");
	}

	function clearThinkingHeading() {
		const hadLatchedThinking = latchedTask?.source === "thinking";
		if (hadLatchedThinking) latchedTask = undefined;
		const showingThinking = shown?.source === "thinking";
		if (!hadLatchedThinking && !showingThinking) return;
		sync(true);
	}

	function onStreamingSummary(summary: string) {
		if (!running) return;
		latchTask(summary, "summary");
		sync();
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
			shown = { ...shown, text: formatted };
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
		latchedTask = undefined;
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
		latchedTask = undefined;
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
		onThinkingHeading,
		needsThinkingHeading,
		clearThinkingHeading,
		onStreamingSummary,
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
