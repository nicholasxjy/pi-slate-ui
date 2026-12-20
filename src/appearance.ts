import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { Theme, VERSION } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, KeybindingsManager, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TerminalColorMode, TUI } from "@earendil-works/pi-tui";
import dark from "../themes/slate-dark.json" with { type: "json" };
import light from "../themes/slate-light.json" with { type: "json" };
import { singleLine } from "./tools.ts";

export const themeNames = [dark.name, light.name] as const;

export type ThemeChoice = "auto" | "dark" | "light";

/** Resolve user-facing theme names/aliases for `/ui-theme`. */
export function resolveThemeAlias(input: string): ThemeChoice | undefined {
	switch (input.trim().toLowerCase()) {
		case "auto":
		case "system":
		case "slate-auto":
			return "auto";
		case "dark":
		case "night":
		case "slate-dark":
			return "dark";
		case "light":
		case "day":
		case "slate-light":
			return "light";
		default:
			return undefined;
	}
}

/** Build an in-memory Slate Theme matching the host color mode and appearance. */
export function slateTheme(
	active: Pick<Theme, "appearance" | "getColorMode">,
	appearance = active.appearance,
): Theme {
	const palette = appearance === "light" ? light : dark;
	const {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg, ...foreground
	} = palette.colors;
	return new Theme(foreground, {
		selectedBg, userMessageBg, customMessageBg, toolPendingBg, toolSuccessBg, toolErrorBg,
		searchMatchBg,
	}, active.getColorMode(), { name: palette.name, appearance });
}

export function aligned(left: string, right: string, width: number): string {
	if (width < 1) return "";
	const end = truncateToWidth(right, width, "");
	const leftWidth = width - visibleWidth(end);
	const start = truncateToWidth(left, Math.max(0, leftWidth - (end ? 1 : 0)), "…");
	return start + " ".repeat(Math.max(0, leftWidth - visibleWidth(start))) + end;
}

export function statusInset(width: number): number {
	if (width >= 40) return 2;
	return width >= 12 ? 1 : 0;
}

export function workspacePath(cwd: string): string {
	const home = homedir();
	const path = cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
	const segments = path.split(sep);
	return singleLine(segments.map((part, i) => {
		if (i >= segments.length - 2 || !part || part === "~" || part.endsWith(":")) return part;
		return [...part][0];
	}).join(sep));
}

export const ICON_FOLDER = "\uf07b";
export const ICON_BRANCH = "\ue725";

export function formatTokens(tokens: number): string {
	const count = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
	if (count < 1000) return String(Math.round(count));
	if (count < 10_000) return `${Number((count / 1000).toFixed(1))}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${Number((count / 1_000_000).toFixed(1))}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

export interface SessionTokenStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	cacheHitRate?: number;
}

export interface ContextGauge {
	text: string;
	percentText: string;
	bar?: { filled: number; total: number };
	tone: "accent" | "warning" | "error" | "muted";
}

/** Format context window usage as a solid-block gauge at the requested density. */
export function formatContextGauge(
	usage: ContextUsage | undefined,
	level: "full" | "compact" | "minimal",
): ContextGauge | undefined {
	if (!usage) return undefined;
	const pct = usage.percent !== null && Number.isFinite(usage.percent)
		? Math.max(0, Math.min(100, Math.round(usage.percent)))
		: (usage.tokens !== null && usage.contextWindow > 0
			? Math.max(0, Math.min(100, Math.round((usage.tokens / usage.contextWindow) * 100)))
			: null);
	const tone: ContextGauge["tone"] = pct === null ? "muted" : pct >= 90 ? "error" : pct >= 75 ? "warning" : "accent";
	const percentText = pct === null ? "—" : `${pct}%`;

	if (level === "minimal") return { text: percentText, percentText, tone };

	const total = level === "full" ? 8 : 4;
	const filled = pct === null ? 0 : Math.max(0, Math.min(total, Math.round((pct / 100) * total)));
	const bar = "█".repeat(total);
	return { text: `${bar} ${percentText}`, percentText, bar: { filled, total }, tone };
}

function renderContextGauge(gauge: ContextGauge, theme: Theme): string {
	if (!gauge.bar) return theme.fg(gauge.tone, gauge.percentText);
	const { filled, total } = gauge.bar;
	const filledBar = filled > 0 ? theme.fg(gauge.tone, "█".repeat(filled)) : "";
	const emptyBar = filled < total ? theme.fg("scrollbarTrack", "█".repeat(total - filled)) : "";
	return `${filledBar}${emptyBar} ${theme.fg(gauge.tone, gauge.percentText)}`;
}

export interface StatusLocation {
	directory: string;
	branch: string;
	diff: string;
}

export interface StatusTelemetryInput {
	location: StatusLocation;
	model: string;
	modelName?: string;
	thinking?: string;
	usage?: ContextUsage;
	tokenStats?: SessionTokenStats;
	statuses?: string;
	welcome?: boolean;
}

function extractModelName(model: string): string {
	if (!model) return "";
	const thinkingSuffix = /\s\((?:minimal|low|medium|high|xhigh|max)\)$/;
	const match = thinkingSuffix.exec(model);
	const withoutThinking = match ? model.slice(0, match.index) : model;
	return withoutThinking.split(" · ")[0] ?? withoutThinking;
}

function formatCost(cost: number): string {
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	if (cost < 1) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(2)}`;
}

function styleDiffCounts(diff: string, theme: Theme): string {
	return diff.replace(/\+\d+|−\d+/g, count =>
		theme.fg(count.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", count),
	);
}

/**
 * Render Row 1 of the bottom statusline: workspace directory & Git branch/diff on the left,
 * optional extension statuses & Pi welcome version on the right, with deterministic shrinking
 * (`dir` -> `git` -> drop right -> drop `dir`).
 */
export function formatStatuslineTopRow(
	input: StatusTelemetryInput,
	width: number,
	theme: Theme,
): string {
	if (width < 1) return "";
	const { location, statuses, welcome } = input;
	const dirName = location.directory ? (basename(location.directory) || location.directory) : "";
	const sepPlain = " | ";
	const sepStyled = theme.fg("dim", sepPlain);

	let rightPlain = statuses ?? "";
	let rightStyled = statuses ? theme.fg("muted", statuses) : "";
	if (welcome) {
		const verPlain = `Pi ${VERSION}`;
		const verStyled = theme.style("Pi ", { fg: "text", bold: true }) + theme.fg("muted", VERSION);
		rightPlain = rightPlain ? `${rightPlain}${sepPlain}${verPlain}` : verPlain;
		rightStyled = rightStyled ? `${rightStyled}${sepStyled}${verStyled}` : verStyled;
	}

	const hasDir = Boolean(location.directory);
	const hasGit = Boolean(location.branch);
	const dir0 = hasDir ? `${ICON_FOLDER} ${location.directory}` : "";
	const dir1 = hasDir ? `${ICON_FOLDER} ${dirName}` : "";
	const git0 = hasGit ? `${ICON_BRANCH} ${location.branch}${location.diff ? ` ${location.diff}` : ""}` : "";
	const git1 = hasGit ? `${ICON_BRANCH} ${location.branch}${location.diff ? "*" : ""}` : "";

	const dirW0 = hasDir ? visibleWidth(dir0) : 0;
	const dirW1 = hasDir ? (dir1 === dir0 ? dirW0 : visibleWidth(dir1)) : 0;
	const gitW0 = hasGit ? visibleWidth(git0) : 0;
	const gitW1 = hasGit ? (git1 === git0 ? gitW0 : visibleWidth(git1)) : 0;
	const rightW = rightPlain ? visibleWidth(rightPlain) : 0;

	let dirLevel: 0 | 1 | 2 = hasDir ? 0 : 2;
	let gitLevel: 0 | 1 | 2 = hasGit ? 0 : 2;

	const leftWidth = (): number => {
		let sum = 0;
		let count = 0;
		if (dirLevel < 2 && hasDir) { sum += dirLevel === 0 ? dirW0 : dirW1; count++; }
		if (gitLevel < 2 && hasGit) { sum += gitLevel === 0 ? gitW0 : gitW1; count++; }
		return count > 1 ? sum + 3 : sum;
	};

	const fits = (allowRight: boolean): boolean => {
		const lw = leftWidth();
		if (!allowRight || !rightW) return lw <= width;
		return lw + (lw > 0 ? 2 : 0) + rightW <= width;
	};

	if (!fits(true) && dirLevel === 0) dirLevel = 1;
	if (!fits(true) && gitLevel === 0) gitLevel = 1;

	const includeRight = rightW > 0 && fits(true);
	if (!includeRight) {
		dirLevel = hasDir ? 0 : 2;
		gitLevel = hasGit ? 0 : 2;
		if (!fits(false) && dirLevel === 0) dirLevel = 1;
		if (!fits(false) && gitLevel === 0) gitLevel = 1;
	}
	if (!fits(includeRight) && dirLevel < 2) {
		dirLevel = 2;
	}

	const parts: string[] = [];
	if (dirLevel < 2 && hasDir) {
		parts.push(theme.fg("accent", dirLevel === 0 ? dir0 : dir1));
	}
	if (gitLevel < 2 && hasGit) {
		if (gitLevel === 0) {
			const diffPart = location.diff ? ` ${styleDiffCounts(location.diff, theme)}` : "";
			parts.push(theme.fg("success", `${ICON_BRANCH} ${location.branch}`) + diffPart);
		} else {
			parts.push(theme.fg("success", git1));
		}
	}
	const leftStyled = parts.join(sepStyled);
	const lw = leftWidth();
	if (!includeRight) return lw <= width ? leftStyled : truncateToWidth(leftStyled, width, "…");
	return leftStyled + " ".repeat(width - lw - rightW) + rightStyled;
}

/**
 * Render Row 2 of the bottom statusline: model, thinking level, solid-block context gauge,
 * and `In`/`Out` token counters on the left, with cache & cost stats on the right when available.
 */
export function formatStatuslineBottomRow(
	input: StatusTelemetryInput,
	width: number,
	theme: Theme,
): string {
	if (width < 1) return "";
	const sepStyled = theme.fg("dim", " | ");
	const modelName = input.modelName ?? extractModelName(input.model);
	const thinking = input.thinking ?? "";
	const stats = input.tokenStats;

	const hasModel = Boolean(modelName);
	const hasThinking = Boolean(thinking);
	const hasCtx = Boolean(input.usage);
	const hasStats = stats !== undefined;

	const ctx0 = hasCtx ? formatContextGauge(input.usage, "full") : undefined;
	const ctx1 = hasCtx ? formatContextGauge(input.usage, "compact") : undefined;
	const ctx2 = hasCtx ? formatContextGauge(input.usage, "minimal") : undefined;

	const inText = hasStats ? `In:${formatTokens(stats.input)}` : "";
	const outText = hasStats ? `Out:${formatTokens(stats.output)}` : "";

	const modelW = hasModel ? visibleWidth(modelName) : 0;
	const thinkingW = hasThinking ? visibleWidth(thinking) : 0;
	const ctxW0 = ctx0 ? visibleWidth(ctx0.text) : 0;
	const ctxW1 = ctx1 ? visibleWidth(ctx1.text) : 0;
	const ctxW2 = ctx2 ? visibleWidth(ctx2.text) : 0;
	const inW = hasStats ? visibleWidth(inText) : 0;
	const outW = hasStats ? visibleWidth(outText) : 0;

	const rightFullPlainParts: string[] = [];
	const rightFullStyledParts: string[] = [];
	let rightCompactPlain = "";
	let rightCompactStyled = "";

	if (stats) {
		if (stats.cacheRead > 0) {
			const text = `R:${formatTokens(stats.cacheRead)}`;
			rightFullPlainParts.push(text);
			rightFullStyledParts.push(theme.fg("success", text));
		}
		if (stats.cacheWrite > 0) {
			const text = `W:${formatTokens(stats.cacheWrite)}`;
			rightFullPlainParts.push(text);
			rightFullStyledParts.push(theme.fg("muted", text));
		}
		if (
			stats.cacheHitRate !== undefined &&
			Number.isFinite(stats.cacheHitRate) &&
			(stats.cacheRead > 0 || stats.cacheWrite > 0)
		) {
			const text = `CH:${Math.round(stats.cacheHitRate)}%`;
			rightFullPlainParts.push(text);
			rightFullStyledParts.push(theme.fg("syntaxKeyword", text));
		}
		if (stats.cost > 0) {
			const text = formatCost(stats.cost);
			rightFullPlainParts.push(text);
			rightFullStyledParts.push(theme.fg("muted", text));
			rightCompactPlain = text;
			rightCompactStyled = theme.fg("muted", text);
		} else if (stats.cacheRead > 0) {
			const text = `R:${formatTokens(stats.cacheRead)}`;
			rightCompactPlain = text;
			rightCompactStyled = theme.fg("success", text);
		}
	}

	const rightFullPlain = rightFullPlainParts.join(" | ");
	const rightFullStyled = rightFullStyledParts.join(sepStyled);
	const rightFullW = rightFullPlain ? visibleWidth(rightFullPlain) : 0;
	const rightCompactW = rightCompactPlain ? visibleWidth(rightCompactPlain) : 0;

	let rightMode: "full" | "compact" | "none" = rightFullW > 0 ? "full" : "none";
	let ctxLevel: 0 | 1 | 2 | 3 = hasCtx ? 0 : 3;
	let showOut = hasStats;
	let showIn = hasStats;
	let showThinking = hasThinking;

	const leftWidth = (): number => {
		let sum = 0;
		let count = 0;
		if (hasModel) { sum += modelW; count++; }
		if (showThinking && hasThinking) { sum += thinkingW; count++; }
		if (ctxLevel < 3 && hasCtx) { sum += ctxLevel === 0 ? ctxW0 : ctxLevel === 1 ? ctxW1 : ctxW2; count++; }
		if (showIn && hasStats) { sum += inW; count++; }
		if (showOut && hasStats) { sum += outW; count++; }
		return count > 1 ? sum + (count - 1) * 3 : sum;
	};

	const rightWidth = (mode: "full" | "compact" | "none"): number =>
		mode === "full" ? rightFullW : mode === "compact" ? rightCompactW : 0;

	const fits = (mode: "full" | "compact" | "none"): boolean => {
		const lw = leftWidth();
		const rw = rightWidth(mode);
		if (!rw) return lw <= width;
		return lw + (lw > 0 ? 2 : 0) + rw <= width;
	};

	if (!fits(rightMode) && rightMode === "full" && rightCompactW > 0) rightMode = "compact";
	if (!fits(rightMode)) rightMode = "none";
	if (!fits("none") && ctxLevel === 0) ctxLevel = 1;
	if (!fits("none") && showOut) showOut = false;
	if (!fits("none") && showIn) showIn = false;
	if (!fits("none") && showThinking) showThinking = false;
	if (!fits("none") && ctxLevel === 1) ctxLevel = 2;

	const leftParts: string[] = [];
	if (hasModel) leftParts.push(theme.style(modelName, { fg: "mdHeading", bold: true }));
	if (showThinking && hasThinking) leftParts.push(theme.fg("syntaxKeyword", thinking));
	if (ctxLevel < 3 && hasCtx) {
		const gauge = ctxLevel === 0 ? ctx0 : ctxLevel === 1 ? ctx1 : ctx2;
		if (gauge) leftParts.push(renderContextGauge(gauge, theme));
	}
	if (showIn && hasStats) leftParts.push(theme.fg("accent", inText));
	if (showOut && hasStats) leftParts.push(theme.fg("muted", outText));

	const leftStyled = leftParts.join(sepStyled);
	const lw = leftWidth();
	const rw = rightWidth(rightMode);
	if (rightMode !== "none" && rw > 0) {
		const rightStyled = rightMode === "full" ? rightFullStyled : rightCompactStyled;
		return leftStyled + " ".repeat(width - lw - rw) + rightStyled;
	}
	return lw <= width ? leftStyled : truncateToWidth(leftStyled, width, "…");
}

/** Render both rows of the adaptive bottom statusline. */
export function formatStatuslineRows(
	input: StatusTelemetryInput,
	width: number,
	theme: Theme,
): [string, string] {
	return [
		formatStatuslineTopRow(input, width, theme),
		formatStatuslineBottomRow(input, width, theme),
	];
}

interface FooterState {
	keys(): KeybindingsManager | undefined;
	welcome(): boolean;
	completing(): boolean;
	location(): StatusLocation;
	usage(): ContextUsage | undefined;
	model(): string;
	modelName?(): string;
	thinking?(): string;
	tokenStats?(): SessionTokenStats;
	syncPalette(): void;
}

export function footer(tui: TUI, theme: Theme, data: ReadonlyFooterDataProvider, state: FooterState): Component {
	let cached: {
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		width: number;
		compact: boolean;
		mode: TUI["mode"];
		welcome: boolean;
		completing: boolean;
		expand: string | undefined;
		statuses: string;
		dir: string;
		branch: string;
		diff: string;
		tokens: number | null | undefined;
		contextWindow: number | undefined;
		percent: number | null | undefined;
		model: string;
		modelName: string | undefined;
		thinking: string | undefined;
		inputTokens: number | undefined;
		outputTokens: number | undefined;
		cacheRead: number | undefined;
		cacheWrite: number | undefined;
		cost: number | undefined;
		cacheHitRate: number | undefined;
	} | undefined;
	let lines: string[] = [];
	return {
		invalidate() { cached = undefined; },
		render(width) {
			state.syncPalette();
			if (width < 1) return [];
			const statusMap = data.getExtensionStatuses();
			const mode = tui.mode;
			const statuses = statusMap.size === 0
				? ""
				: Array.from(statusMap.values(), singleLine).filter(Boolean).join(mode === "regular" ? "  ·  " : " | ");
			const completing = state.completing();
			if (mode === "regular" && completing) {
				return statuses ? [theme.fg("muted", truncateToWidth(statuses, width, "…"))] : [];
			}

			const keys = state.keys();
			const expand = keys?.getKeys("app.tools.expand")[0];
			const welcome = state.welcome();
			const compact = tui.terminal.rows < 18;
			const location = state.location();
			const usage = state.usage();
			const model = state.model();
			const modelName = state.modelName?.();
			const thinking = state.thinking?.();
			const tokenStats = mode === "regular" ? undefined : state.tokenStats?.();

			const themeName = theme.name;
			const colorMode = theme.getColorMode();
			const themeColors = theme.colors;
			if (
				cached &&
				cached.themeName === themeName &&
				cached.colorMode === colorMode &&
				cached.themeColors === themeColors &&
				cached.width === width &&
				cached.compact === compact &&
				cached.mode === mode &&
				cached.welcome === welcome &&
				cached.completing === completing &&
				cached.expand === expand &&
				cached.statuses === statuses &&
				cached.dir === location.directory &&
				cached.branch === location.branch &&
				cached.diff === location.diff &&
				cached.tokens === usage?.tokens &&
				cached.contextWindow === usage?.contextWindow &&
				cached.percent === usage?.percent &&
				cached.model === model &&
				cached.modelName === modelName &&
				cached.thinking === thinking &&
				cached.inputTokens === tokenStats?.input &&
				cached.outputTokens === tokenStats?.output &&
				cached.cacheRead === tokenStats?.cacheRead &&
				cached.cacheWrite === tokenStats?.cacheWrite &&
				cached.cost === tokenStats?.cost &&
				cached.cacheHitRate === tokenStats?.cacheHitRate
			) {
				return lines;
			}
			cached = {
				themeName, colorMode, themeColors, width, compact, mode, welcome, completing,
				expand, statuses,
				dir: location.directory, branch: location.branch, diff: location.diff,
				tokens: usage?.tokens, contextWindow: usage?.contextWindow, percent: usage?.percent,
				model, modelName, thinking,
				inputTokens: tokenStats?.input, outputTokens: tokenStats?.output,
				cacheRead: tokenStats?.cacheRead, cacheWrite: tokenStats?.cacheWrite,
				cost: tokenStats?.cost, cacheHitRate: tokenStats?.cacheHitRate,
			};

			if (mode === "regular") {
				const gauge = formatContextGauge(usage, "compact");
				const details = [model, gauge?.text, expand && `${expand} tools`, statuses].filter(Boolean).join(" · ");
				lines = [theme.fg("muted", truncateToWidth(details, width, "…"))];
				return lines;
			}

			const inset = statusInset(width);
			const room = Math.max(1, width - 2 * inset);
			const pad = " ".repeat(inset);
			const telemetryInput: StatusTelemetryInput = {
				location, model, modelName, thinking, usage, tokenStats, statuses, welcome,
			};

			if (compact || completing) {
				lines = [pad + formatStatuslineBottomRow(telemetryInput, room, theme)];
				return lines;
			}

			const [row1, row2] = formatStatuslineRows(telemetryInput, room, theme);
			lines = [pad + row1, pad + row2];
			return lines;
		},
	};
}
