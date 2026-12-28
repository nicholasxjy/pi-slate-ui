import type { AssistantMessage, AssistantMessageEvent, UserMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, keyText, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, type DefaultTextStyle, type MarkdownTheme, MouseRegion, Spacer, Text, matchesKey, sliceByColumn, stripTerminalSequences, type TerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { activityPalette, activityPhase, activityRailTokens, toolActivityColor, ToolRailAnimation } from "./activity-rail.ts";
import { CompactGroupTracker, EMPTY_LINES } from "./compact-groups.ts";
import { DEFAULT_COMPACT_CONFIG, type CompactConfig } from "./compact.ts";
import { hasBg } from "./palette.ts";
import { PromptSources } from "./prompt-source.ts";
import { decorateUserPrompt, type PromptOptions, setPromptExpanded } from "./user-prompt.ts";
import type { installSkillCommands } from "./skill-commands.ts";
import { decorateSkill, skillArgumentRows } from "./skill.ts";
import { alignNotice, alignPluginRecord, isPluginRecord } from "./plugin-output.ts";
import { highlightCommand } from "./shell-highlight.ts";
import { ToolRows, paintPendingToolLine, singleLine, terminalText, toolRowLayout } from "./tools.ts";

interface MarkdownInternals {
	theme: MarkdownTheme;
	defaultTextStyle?: DefaultTextStyle;
	paddingX: number;
	render(width: number): readonly string[];
	invalidate(): void;
}

function mdInternals(md: Markdown): MarkdownInternals {
	return md as unknown as MarkdownInternals;
}

function mouseRegionChild(region: MouseRegion): Component | undefined {
	return (region as unknown as { child?: Component }).child;
}

const TIMING_ENTRY = "pi-slate-ui:thinking-duration";
const ASSISTANT_PAD_X = 2;
const THINKING_PREVIEW_LINES = 3;
type Durations = Record<number, number>;

// Pi groups consecutive thinking chunks into a single interactive region.
function* thinkingRuns(message: AssistantMessage, times?: Durations, starts?: ReadonlyMap<number, number>) {
	let visibleBlocks = 0;
	for (let i = 0; i < message.content.length;) {
		const content = message.content[i];
		if (content.type !== "thinking") {
			if (content.type === "text" && content.text.trim()) visibleBlocks++;
			i++;
			continue;
		}
		const start = i;
		let ms: number | undefined;
		let hasText = false;
		let active = false;
		for (; i < message.content.length; i++) {
			const part = message.content[i];
			if (part.type !== "thinking") break;
			hasText ||= Boolean(part.thinking.trim());
			active ||= starts?.has(i) === true;
			const time = times?.[i];
			if (typeof time === "number" && Number.isFinite(time) && time >= 0) ms = (ms ?? 0) + time;
		}
		yield { active, hasText, ms, start, visibleBlocks };
		if (hasText) visibleBlocks++;
	}
}

class ThinkingBlock implements Component {
	private body?: Component;
	private pad = 0;
	private expanded = false;
	private layoutCache?: {
		width: number;
		open: boolean;
		selected: boolean;
		minimal: boolean;
		compactEnabled: boolean;
		compactStreamPreview: boolean;
		active: boolean;
		expanded: boolean;
		ms: number | undefined;
		pad: number;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		bodyLines: readonly string[] | undefined;
		margin: string;
		railWidth: number;
		headerRest: string;
		bodyContent: string[];
		selectedHeaderSuffix: string;
		selectedBodySuffixes: string[];
		selectedTop?: string;
		selectedBottom?: string;
		staticRows?: string[];
	};
	private animCache?: {
		phase: number;
		rows: string[];
	};
	private active = false;
	private ms?: number;
	foldWithMessage = false;

	get suppressed(): boolean {
		return this.foldWithMessage && this.compact().enabled && !this.active && !this.expanded && !this.isSelected();
	}

	private readonly theme: Theme;
	private readonly tui: TUI;
	private hidden: boolean;
	private readonly isSelected: () => boolean;
	private readonly compact: () => CompactConfig;
	private readonly canDeferMarkdown: (body?: Component) => boolean;
	private readonly onDirty?: () => void;

	constructor(
		theme: Theme, tui: TUI, hidden: boolean, isSelected: () => boolean,
		compact: () => CompactConfig, canDeferMarkdown: (body?: Component) => boolean,
		onDirty?: () => void,
	) {
		this.theme = theme;
		this.tui = tui;
		this.hidden = hidden;
		this.isSelected = isSelected;
		this.compact = compact;
		this.canDeferMarkdown = canDeferMarkdown;
		this.onDirty = onDirty;
	}

	get isExpanded() { return this.expanded; }
	get isActive() { return this.active; }
	get hasBody() { return this.body !== undefined; }

	update(body: Component | undefined, pad: number, active: boolean, ms: number | undefined) {
		if (this.body === body && this.pad === pad && this.active === active && this.ms === ms) return;
		if (this.active && !active) this.expanded = false;
		this.body = body;
		this.pad = pad;
		this.active = active;
		this.ms = ms;
		this.layoutCache = undefined;
		this.animCache = undefined;
	}

	private get open() {
		return this.expanded || (this.active && !this.hidden);
	}

	setHidden(hidden: boolean) {
		this.hidden = hidden;
		this.setExpanded(!hidden && !this.active);
	}

	setExpanded(expanded = !this.expanded) {
		this.expanded = expanded;
		this.layoutCache = undefined;
		this.animCache = undefined;
		this.onDirty?.();
		this.tui.requestRender();
	}

	showSelection(width: number) {
		return width >= 12 && this.tui.mode === "fullscreen" && this.isSelected();
	}

	invalidate() { this.layoutCache = undefined; this.animCache = undefined; this.body?.invalidate(); }

	render(width: number): readonly string[] {
		if (width < 1 || this.suppressed) return EMPTY_LINES;
		const minimal = this.tui.mode === "regular";
		const compactCfg = this.compact();
		const compactEnabled = compactCfg.enabled;
		const compactStreamPreview = compactCfg.streamingPreview;
		const open = this.open;
		const selected = this.showSelection(width);
		const phase = this.active && open && !minimal ? activityPhase() : -1;
		const themeName = this.theme.name;
		const colorMode = this.theme.getColorMode();
		const themeColors = this.theme.colors;
		const margin = !minimal && width >= 12 ? "  " : "";
		const desiredRailWidth = 2;
		const railWidth = width > margin.length + 3 ? desiredRailWidth : 0;
		const rightMargin = margin ? 2 : 0;
		const room = Math.max(1, width - margin.length - (open ? railWidth : 0) - rightMargin);
		if (this.layoutCache && (this.layoutCache.themeName !== themeName || this.layoutCache.colorMode !== colorMode || this.layoutCache.themeColors !== themeColors)) {
			this.body?.invalidate();
		}
		const hidePreview = this.active && !this.expanded && compactEnabled && !compactStreamPreview;
		const bodyLines = open && (!hidePreview || !this.canDeferMarkdown(this.body))
			? this.body?.render(room + 2 * this.pad) : undefined;
		let layout = this.layoutCache;
		if (
			!layout ||
			layout.width !== width ||
			layout.open !== open ||
			layout.selected !== selected ||
			layout.minimal !== minimal ||
			layout.compactEnabled !== compactEnabled ||
			layout.compactStreamPreview !== compactStreamPreview ||
			layout.active !== this.active ||
			layout.expanded !== this.expanded ||
			layout.ms !== this.ms ||
			layout.pad !== this.pad ||
			layout.themeName !== themeName ||
			layout.colorMode !== colorMode ||
			layout.themeColors !== themeColors ||
			layout.bodyLines !== bodyLines
		) {
			const { theme } = this;
			const labelText = this.active ? "Thinking…" : "Thought";
			const label = minimal
				? theme.style(labelText, { bold: true, dim: true })
				: theme.fg(selected ? "text" : open ? "thinkingText" : "muted", labelText);
			const detail = !this.active && this.ms !== undefined ? ` · ${(this.ms / 1000).toFixed(1)}s` : "";
			const styledDetail = minimal ? theme.style(detail, { dim: true }) : theme.fg("dim", detail);
			const rawHeaderTail = " " + label + styledDetail;
			const contentLines: string[] = [];
			if (bodyLines?.length && !hidePreview) {
				let body = bodyLines;
				if (this.active && !this.expanded) {
					if (compactEnabled) {
						let lastLine: string | undefined;
						for (let i = body.length - 1; i >= 0; i--) {
							if (stripTerminalSequences(body[i]).trim().length > 0) {
								lastLine = body[i];
								break;
							}
						}
						body = lastLine !== undefined ? [lastLine] : [];
					} else if (body.length > THINKING_PREVIEW_LINES) {
						contentLines.push(theme.fg("dim", "…"));
						body = body.slice(-THINKING_PREVIEW_LINES);
					}
				}
				for (let i = 0; i < body.length; i++) {
					contentLines.push(sliceByColumn(body[i], this.pad, room, true));
				}
			}

			if (minimal || !this.active || !open) {
				const diamond = theme.fg("dim", "◇");
				const allLines = [diamond + rawHeaderTail, ...contentLines];
				const settledRail = theme.fg("borderMuted", "│");
				const side = selected ? theme.fg("border", "│") : "";
				const rows = allLines.map((line, index) => {
					if (minimal) {
						if (index === 0) return truncateToWidth(line, width);
						const body = truncateToWidth(line, room).replace(/\x1b\[(0?|22|23)m/g, "$&\x1b[2;3m");
						return (railWidth ? `${theme.fg("dim", "│")} ` : "") + theme.style(body, { dim: true, italic: true });
					}
					const rail = open && railWidth ? `${settledRail} ` : "";
					const content = rail + truncateToWidth(line, room);
					if (!selected) return margin + content;
					return ` ${side}${content}${" ".repeat(Math.max(0, width - 4 - visibleWidth(content)))}${side}`;
				});
				if (selected) {
					const gap = " ".repeat(Math.max(0, width - 4));
					rows.unshift(" " + theme.fg("border", `┌${gap}┐`));
					rows.push(" " + theme.fg("border", `└${gap}┘`));
				}
				layout = {
					width, open, selected, minimal, compactEnabled, compactStreamPreview, active: this.active, expanded: this.expanded, ms: this.ms,
					pad: this.pad, themeName, colorMode, themeColors, bodyLines, margin, railWidth,
					headerRest: "", bodyContent: [], selectedHeaderSuffix: "", selectedBodySuffixes: [],
					staticRows: rows,
				};
			} else {
				const headerRest = room > 1 ? truncateToWidth(rawHeaderTail, room - 1) : "";
				const bodyContent = contentLines.map(line => truncateToWidth(line, room));
				const side = selected ? theme.fg("border", "│") : "";
				const railW = open && railWidth ? 2 : 0;
				const selectedHeaderSuffix = selected
					? `${" ".repeat(Math.max(0, width - 4 - railW - 1 - visibleWidth(headerRest)))}${side}`
					: "";
				const selectedBodySuffixes = selected
					? bodyContent.map(line => `${" ".repeat(Math.max(0, width - 4 - railW - visibleWidth(line)))}${side}`)
					: [];
				const gap = selected ? " ".repeat(Math.max(0, width - 4)) : "";
				layout = {
					width, open, selected, minimal, compactEnabled, compactStreamPreview, active: this.active, expanded: this.expanded, ms: this.ms,
					pad: this.pad, themeName, colorMode, themeColors, bodyLines, margin, railWidth,
					headerRest, bodyContent, selectedHeaderSuffix, selectedBodySuffixes,
					selectedTop: selected ? " " + theme.fg("border", `┌${gap}┐`) : undefined,
					selectedBottom: selected ? " " + theme.fg("border", `└${gap}┘`) : undefined,
				};
			}
			this.layoutCache = layout;
			this.animCache = undefined;
		}
		if (layout.staticRows) return layout.staticRows;
		if (this.animCache && this.animCache.phase === phase) return this.animCache.rows;

		const fg = activityPalette(this.theme, "thinking");
		const railTokens = activityRailTokens(this.theme, "thinking");
		const hasRail = layout.open && layout.railWidth > 0;
		const lead = layout.selected ? ` ${this.theme.fg("border", "│")}` : layout.margin;
		const total = 1 + layout.bodyContent.length;
		const rows: string[] = new Array(total + (layout.selected ? 2 : 0));
		let outIdx = 0;
		if (layout.selectedTop !== undefined) rows[outIdx++] = layout.selectedTop;
		const hdrRail = hasRail ? `${railTokens[phase & 31]} ` : "";
		rows[outIdx++] = `${lead}${hdrRail}${fg[phase & 31]}◇\x1b[39m${layout.headerRest}${layout.selectedHeaderSuffix}`;
		for (let i = 0; i < layout.bodyContent.length; i++) {
			const rowIdx = i + 1;
			const rail = hasRail ? `${railTokens[(phase + 2 * rowIdx) & 31]} ` : "";
			rows[outIdx++] = `${lead}${rail}${layout.bodyContent[i]}${layout.selected ? layout.selectedBodySuffixes[i] : ""}`;
		}
		if (layout.selectedBottom !== undefined) rows[outIdx] = layout.selectedBottom;
		this.animCache = { phase, rows };
		return rows;
	}
}

function createAssistantMarkdownTheme(base: MarkdownTheme, theme: Theme, minimalThinking?: () => boolean): MarkdownTheme {
	return {
		...base,
		heading(text) {
			const clean = text.replace(/\x1b\[(?:4|24)m/g, "");
			return theme.style(clean, { fg: minimalThinking ? "thinkingText" : "mdHeading", bold: true });
		},
		link(text) {
			// Pi has already colored the label's text runs. Keep nested code and emphasis intact.
			const body = theme.getFgAnsi(minimalThinking ? "thinkingText" : "text");
			const label = text.replaceAll(body, theme.getFgAnsi("mdLink"));
			return theme.style(label, { fg: "mdLink", underline: true });
		},
		linkUrl(text) {
			return theme.fg("mdLinkUrl", text);
		},
		code(text) {
			return theme.style(text, { fg: "mdCode" });
		},
		codeBlock(text) {
			return theme.fg("mdCodeBlock", text);
		},
		codeBlockBorder(text) {
			return theme.fg("mdCodeBlockBorder", text);
		},
		quote(text) {
			return theme.fg("mdQuote", text.replace(/\x1b\[(?:3|23)m/g, ""));
		},
		quoteBorder(text) {
			return theme.fg("mdQuoteBorder", text);
		},
		hr() {
			return theme.fg("mdHr", "───");
		},
		listBullet(text) {
			return theme.fg("mdListBullet", text.replace(/^[-+*](?=\s)/, "•"));
		},
	};
}

function styleAssistantMarkdown(
	mdComponent: Markdown,
	theme: Theme,
	mdTheme: MarkdownTheme,
	padX: number,
	minimalThinking?: () => boolean,
): () => void {
	const md = mdInternals(mdComponent);
	const originalTheme = md.theme;
	const originalDefaultStyle = md.defaultTextStyle;
	const originalPadX = md.paddingX;
	const originalRender = md.render;
	let lastName = theme.name;
	let lastMode = theme.getColorMode();
	let lastColors = theme.colors;
	let lastMinimal = minimalThinking?.();
	md.theme = mdTheme;
	md.defaultTextStyle = {
		color: (text: string) => theme.fg(minimalThinking ? "thinkingText" : "text", text),
	};
	md.paddingX = padX;
	md.invalidate();
	// Pi already caches Markdown lines by text and width. Only invalidate for
	// the extra presentation state Slate controls. Transformers still run in Pi.
	const render: MarkdownInternals["render"] = width => {
		const name = theme.name;
		const mode = theme.getColorMode();
		const colors = theme.colors;
		const minimal = minimalThinking?.();
		const nextPad = width >= 16 ? padX : Math.min(padX, originalPadX, 1);
		if (lastMinimal !== minimal || md.paddingX !== nextPad ||
			lastName !== name || lastMode !== mode || lastColors !== colors) {
			lastMinimal = minimal;
			lastName = name;
			lastMode = mode;
			lastColors = colors;
			md.paddingX = nextPad;
			md.invalidate();
		}
		return originalRender.call(mdComponent, width);
	};
	md.render = render;
	return () => {
		md.theme = originalTheme;
		md.defaultTextStyle = originalDefaultStyle;
		md.paddingX = originalPadX;
		if (md.render === render) md.render = originalRender;
		md.invalidate();
	};
}

// Extensions may start and finish turns before Pi mounts the transcript.
export class ThinkingTimings {
	private readonly durations = new WeakMap<AssistantMessage, Durations>();
	private current: Durations = {};
	private readonly thinkingStarts = new Map<number, number>();
	private currentMessage?: AssistantMessage;

	resetMessage() {
		this.current = {};
		this.currentMessage = undefined;
		this.thinkingStarts.clear();
	}

	private finishThinking(index: number) {
		const start = this.thinkingStarts.get(index);
		if (start === undefined) return;
		this.current[index] = Math.round(performance.now() - start);
		this.thinkingStarts.delete(index);
	}

	updateMessage(message: AssistantMessage, event: AssistantMessageEvent | "message_end") {
		this.currentMessage = message;
		this.durations.set(message, this.current);
		if (event === "message_end") {
			for (const index of this.thinkingStarts.keys()) this.finishThinking(index);
		} else if (event.type === "thinking_end") {
			this.finishThinking(event.contentIndex);
		} else if (event.type === "thinking_start" || event.type === "thinking_delta") {
			if (!this.thinkingStarts.has(event.contentIndex)) this.thinkingStarts.set(event.contentIndex, performance.now());
		}
	}

	get thinkingSince() { return this.thinkingStarts.values().next().value; }

	save(pi: ExtensionAPI, message: AssistantMessage, id: string) {
		const ms = this.durations.get(message);
		if (ms && Object.keys(ms).length) pi.appendEntry(TIMING_ENTRY, { id, ms });
	}

	restore(manager: ExtensionContext["sessionManager"]) {
		for (const entry of manager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== TIMING_ENTRY) continue;
			const data = entry.data as { id?: string; ms?: Durations } | undefined;
			const target = data?.id && manager.getEntry(data.id);
			if (target && target.type === "message" && target.message.role === "assistant" && data.ms && typeof data.ms === "object") {
				this.durations.set(target.message, data.ms);
			}
		}
	}

	runs(message: AssistantMessage) {
		const starts = message === this.currentMessage ? this.thinkingStarts : undefined;
		return thinkingRuns(message, this.durations.get(message), starts);
	}
}

/** Pi exposes assistant components but has no assistant renderer registration. Decorate only the
 * mounted transcript instances, leaving their Markdown, tool handling and OSC prompt zones intact. */
export class ThinkingTranscript {
	readonly timings: ThinkingTimings;
	private chat?: Container;
	private mounted = new Map<Component, () => void>();
	private count = 0;
	private last?: Component;
	private selected?: ThinkingBlock;
	private latest?: ThinkingBlock;
	private latestPrompt?: Component;
	private selectedPrompt?: (open: boolean) => boolean;
	private readonly promptSource = new PromptSources();
	private templates?: Set<string>;
	private manager?: ExtensionContext["sessionManager"];
	private enabled = true;
	private readonly assistantThinking = new WeakMap<Component, readonly ThinkingBlock[]>();

	private readonly pi: ExtensionAPI;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly displayUser?: (message: UserMessage, id?: string) => PromptOptions | undefined;

	private readonly requestToolFrame?: () => void;
	private readonly skillCommands?: Pick<ReturnType<typeof installSkillCommands>, "tokens" | "invocation">;
	private readonly compact: () => CompactConfig;
	private readonly onHideThinkingChange?: (hidden: boolean) => void;
	private readonly getToolsExpanded: () => boolean;
	private lastGlobalToolsExpanded = false;
	private readonly toolFrame = new ToolFrame();
	private readonly groupTracker: CompactGroupTracker;
	private chatBound?: Container;
	private chatCleanup?: () => void;
	constructor(pi: ExtensionAPI, tui: TUI, theme: Theme, displayUser?: (message: UserMessage, id?: string) => PromptOptions | undefined,
		requestToolFrame?: () => void, skillCommands?: ThinkingTranscript["skillCommands"], timings = new ThinkingTimings(),
		compact: () => CompactConfig = () => DEFAULT_COMPACT_CONFIG,
		onHideThinkingChange?: (hidden: boolean) => void,
		getToolsExpanded: () => boolean = () => false) {
		this.timings = timings;
		this.skillCommands = skillCommands;
		this.requestToolFrame = requestToolFrame;
		this.pi = pi;
		this.tui = tui;
		this.theme = theme;
		this.displayUser = displayUser;
		this.compact = compact;
		this.onHideThinkingChange = onHideThinkingChange;
		this.getToolsExpanded = getToolsExpanded;
		this.lastGlobalToolsExpanded = getToolsExpanded();
		this.groupTracker = new CompactGroupTracker(theme, () => this.tui.requestRender(), {
			groupRunning: () => !this.compact().streamingPreview,
			isEmptyAssistant: (comp) => this.isEmptyAssistantComponent(comp),
			isThoughtOnlyCandidate: (comp) => this.isThoughtOnlyCandidate(comp),
			isThoughtOnlyCollapsed: (comp) => this.isThoughtOnlyCollapsed(comp),
			collapseThought: (comp) => this.collapseThought(comp),
			isFailedTool,
		});
	}

	onGlobalToolsExpandedChange(expanded: boolean): void {
		this.lastGlobalToolsExpanded = expanded;
		if (!expanded) this.groupTracker.clearExpandedGroups();
		this.groupTracker.invalidate();
		this.tui.requestRender();
	}

	private bindChat(chat: Container) {
		if (this.chatBound === chat) return;
		this.chatCleanup?.();
		this.chatBound = chat;
		const originalRender = chat.render;
		const originalHandleMouse = chat.handleMouse;
		const renderChat: Container["render"] = (width) => {
			const grouping = this.isCompactGroupingActive();
			if (grouping) this.groupTracker.beginFrame(chat);
			this.toolFrame.begin(this.compact().enabled, grouping);
			try {
				return originalRender.call(chat, width);
			} finally {
				this.toolFrame.end();
				if (grouping) this.groupTracker.endFrame();
			}
		};
		const handleMouseChat: Container["handleMouse"] = (event) => {
			if (this.isCompactGroupingActive()) {
				this.groupTracker.sync(chat);
			}
			return originalHandleMouse.call(chat, event);
		};
		chat.render = renderChat;
		chat.handleMouse = handleMouseChat;
		this.chatCleanup = () => {
			if (chat.render === renderChat) chat.render = originalRender;
			if (chat.handleMouse === handleMouseChat) chat.handleMouse = originalHandleMouse;
			if (this.chatBound === chat) this.chatBound = undefined;
		};
	}

	startUserMessage(message: UserMessage, header?: Component) {
		this.selected = undefined;
		this.groupTracker.markDirty();
		this.prepare(header);
		this.promptSource.start(message, this.chat, this.pi.getSettings().outputPad ?? 1);
	}

	private promptOptions(component: Component): PromptOptions {
		const { messageId, timestamp } = component as { messageId?: string; timestamp?: string };
		const entry = messageId ? this.manager?.getEntry(messageId) : undefined;
		const message = this.promptSource.get(component, messageId) ?? (entry?.type === "message" && entry.message.role === "user" ? entry.message : undefined);
		this.templates ??= new Set(this.pi.getCommands().filter(cmd => cmd.source === "prompt").map(cmd => `/${cmd.name}`));
		this.latestPrompt = component;
		return {
			timestamp: message?.timestamp ?? timestamp,
			...(message && this.displayUser?.(message, messageId)),
			skills: this.skillCommands?.tokens(),
			templates: this.templates,
			requestRender: () => this.tui.requestRender(),
			onSelect: expand => { this.selectedPrompt = expand; this.selected = undefined; },
			compact: () => this.compact().enabled,
			regular: this.tui.mode === "regular",
		};
	}

	restore(manager: ExtensionContext["sessionManager"]) {
		this.manager = manager;
		this.timings.restore(manager);
	}

	dispose() {
		this.enabled = false;
		this.chatCleanup?.();
		this.chatCleanup = undefined;
		this.groupTracker.dispose();
		for (const restore of this.mounted.values()) restore();
		this.mounted.clear();
		this.promptSource.dispose(this.chat);
		this.selected = this.latest = undefined;
	}

	invalidateAll() {
		this.groupTracker.invalidate();
		this.chat?.invalidate();
	}

	private isCompactGroupingActive(): boolean {
		if (this.toolFrame.grouping !== undefined) return this.toolFrame.grouping;
		const globalExpanded = this.getToolsExpanded();
		if (globalExpanded !== this.lastGlobalToolsExpanded) {
			if (!globalExpanded) this.groupTracker.clearExpandedGroups();
			this.groupTracker.invalidate();
			this.lastGlobalToolsExpanded = globalExpanded;
		}
		return this.enabled && this.compact().enabled && !globalExpanded && this.tui.mode === "fullscreen" && this.chat !== undefined;
	}

	private isEmptyAssistantComponent(component: Component): boolean {
		if (!(component instanceof AssistantMessageComponent)) return false;
		const blocks = this.assistantThinking.get(component);
		if (blocks?.length) {
			// A hidden thought between tools takes no space in regular scrollback.
			return this.tui.mode === "regular" && blocks.every(block => block.suppressed) && this.isThoughtOnlyCandidate(component);
		}
		const content = component.children[0];
		if (content instanceof Container && content.children.length > 0) return false;
		const message = (component as unknown as { lastMessage?: AssistantMessage }).lastMessage;
		if (!message) return true;
		for (const run of this.timings.runs(message)) {
			if (run.hasText || run.active || run.ms !== undefined) return false;
		}
		return isEmptyAssistant(component);
	}

	private isThoughtOnlyCandidate(component: Component): boolean {
		if (!(component instanceof AssistantMessageComponent)) return false;
		const message = (component as unknown as { lastMessage?: AssistantMessage }).lastMessage;
		if (!message) return false;
		if (message.stopReason === "length" || message.stopReason === "error" || message.stopReason === "aborted") return false;
		for (const part of message.content) {
			if (part.type === "text" && part.text.trim()) return false;
		}
		const blocks = this.assistantThinking.get(component);
		if (blocks && blocks.length > 0) {
			return blocks.every(block => !block.isActive);
		}
		let hasThinkingRun = false;
		for (const run of this.timings.runs(message)) {
			if (!run.hasText && !run.active && run.ms === undefined) continue;
			if (run.active) return false;
			hasThinkingRun = true;
		}
		return hasThinkingRun;
	}

	private isThoughtOnlyCollapsed(component: Component): boolean {
		if (!this.isThoughtOnlyCandidate(component)) return false;
		const blocks = this.assistantThinking.get(component);
		if (!blocks || blocks.length === 0) return true;
		return blocks.every(block => !block.isExpanded && block !== this.selected);
	}

	private collapseThought(component: AssistantMessageComponent): void {
		const blocks = this.assistantThinking.get(component);
		if (!blocks) return;
		for (const block of blocks) {
			if (this.selected === block) this.selected = undefined;
			if (block.isExpanded) block.setExpanded(false);
		}
	}

	private latestThinkingBlock(): ThinkingBlock | undefined {
		if (!this.chat) return this.latest;
		const children = this.chat.children;
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i];
			if (!(child instanceof AssistantMessageComponent)) continue;
			const blocks = this.assistantThinking.get(child);
			if (!blocks) continue;
			for (let j = blocks.length - 1; j >= 0; j--) {
				if (blocks[j].hasBody) return blocks[j];
			}
		}
		return this.latest;
	}

	handleKey(data: string, keys: KeybindingsManager): boolean {
		if (matchesKey(data, "ctrl+e")) {
			const bound = Object.values(keys.getUserBindings()).some(binding =>
				Array.isArray(binding) ? binding.includes("ctrl+e") : binding === "ctrl+e");
			if (bound) return false;
			const block = this.selected ?? this.latestThinkingBlock();
			if (!block) return false;
			block.setExpanded();
			this.groupTracker.markDirty();
			return true;
		}
		if (!this.selected) {
			const open = matchesKey(data, "right");
			if (!open && !matchesKey(data, "left")) return false;
			if (this.selectedPrompt) return this.selectedPrompt(open);
			return this.latestPrompt ? setPromptExpanded(this.latestPrompt, open) : false;
		}
		if (matchesKey(data, "right")) this.selected.setExpanded(true);
		else if (matchesKey(data, "left")) this.selected.setExpanded(false);
		else { this.selected = undefined; this.groupTracker.markDirty(); return false; }
		this.groupTracker.markDirty();
		return true;
	}

	prepare(header: Component | undefined) {
		if (!this.chat && header && Array.isArray(this.tui.children)) {
			const document = this.tui.children.find(root => root instanceof Container &&
				root.children[0] instanceof Container && root.children[0].children.includes(header));
			const chat = document instanceof Container ? document.children[2] : undefined;
			if (chat instanceof Container) {
				this.chat = chat;
				if (this.manager) this.promptSource.restoreImages(chat, this.manager, this.pi.getSettings().outputPad ?? 1);
			}
		}
		if (!this.chat) return;
		this.bindChat(this.chat);
		const children = this.chat.children;
		let childrenChanged = false;
		if (children[this.count - 1] !== this.last) {
			childrenChanged = true;
			if (this.manager) this.promptSource.restoreImages(this.chat, this.manager, this.pi.getSettings().outputPad ?? 1);
			const present = new Set(children);
			for (const [component, restore] of this.mounted) {
				if (!present.has(component)) { restore(); this.mounted.delete(component); }
			}
			this.count = 0;
			this.selectedPrompt = undefined;
			this.latestPrompt = undefined;
			this.selected = this.latest = undefined;
		}
		for (; this.count < children.length; this.count++) {
			const child = children[this.count];
			if (this.mounted.has(child)) continue;
			childrenChanged = true;
			if (child instanceof AssistantMessageComponent) this.decorate(child);
			else if (child instanceof UserMessageComponent) {
				if (skillArgumentRows(children, this.count - 2)) continue;
				this.mounted.set(child, decorateUserPrompt(child, this.theme, () => this.tui.mode === "fullscreen", this.promptOptions(child)));
			} else if (child instanceof SkillInvocationMessageComponent) {
				this.mounted.set(child, decorateSkill(child, this.theme, this.promptOptions(child), this.chat, this.count, this.skillCommands?.invocation));
			} else if (child instanceof BashExecutionComponent) {
				this.mounted.set(child, decorateBashExecution(child, this.theme, () => this.tui.mode === "fullscreen", this.requestToolFrame, this.compact));
			} else if (child instanceof ToolExecutionComponent) {
				this.mounted.set(child, decorateToolSpacing(
					child, this.chat, () => this.compact().enabled,
					prev => this.isEmptyAssistantComponent(prev),
					() => this.isCompactGroupingActive(),
					this.groupTracker, this.toolFrame,
				));
			} else if (child instanceof Text) {
				this.mounted.set(child, alignNotice(child, () => this.tui.mode === "fullscreen", () => this.pi.getSettings().outputPad ?? 1));
			} else if (isPluginRecord(child)) {
				this.mounted.set(child, alignPluginRecord(child, this.theme, () => this.tui.mode === "fullscreen", () => this.compact().enabled));
			}
		}
		if (childrenChanged) this.groupTracker.markDirty();
		this.last = children.at(-1);
	}

	private decorate(component: AssistantMessageComponent) {
		const content = component.children[0];
		if (!(content instanceof Container)) return;
		const initial = this.pi.getSettings();
		let pad: number = initial.outputPad ?? 1;
		const host = component as unknown as { hideThinkingBlock?: boolean; markdownTransformers?: unknown };
		let hidden = typeof host.hideThinkingBlock === "boolean" ? host.hideThinkingBlock : Boolean(initial.hideThinkingBlock);
		// Pi 1.8 captures this array when it creates each Markdown slot. Keep calling
		// render for stateful transformers, replaced lists and unfamiliar components.
		const transformers = host.markdownTransformers;
		const canDeferMarkdown = (body?: Component) => {
			if (!Array.isArray(transformers) || transformers.length || host.markdownTransformers !== transformers) return false;
			if (!(body instanceof MouseRegion) || body.constructor !== MouseRegion) return false;
			const inner = mouseRegionChild(body);
			return inner instanceof Markdown && inner.constructor === Markdown;
		};
		const blocks = new Map<number, ThinkingBlock>();
		const regions = new Map<ThinkingBlock, MouseRegion>();
		const markdownRestores = new Map<Markdown, () => void>();
		const update = component.updateContent;
		const setHidden = component.setHideThinkingBlock;
		const setPad = component.setOutputPad;
		let baseTheme: MarkdownTheme | undefined;
		let assistantTheme: MarkdownTheme | undefined;
		let thinkingTheme: MarkdownTheme | undefined;
		const getAssistantTheme = (): MarkdownTheme => {
			baseTheme ??= getBaseMarkdownTheme(component);
			return (assistantTheme ??= createAssistantMarkdownTheme(baseTheme, this.theme));
		};
		const minimalThinking = () => this.tui.mode === "regular";
		const getThinkingTheme = (): MarkdownTheme => {
			baseTheme ??= getBaseMarkdownTheme(component);
			return (thinkingTheme ??= createAssistantMarkdownTheme(baseTheme, this.theme, minimalThinking));
		};

		const decorateContent: typeof update = (message, streaming) => {
			update.call(component, message, streaming);
			if (!this.enabled) return;
			const fullscreen = this.tui.mode === "fullscreen";
			const slots = content.children.flatMap((child, index) => child instanceof MouseRegion || child instanceof Markdown ? [index] : []);
			const framed = new Map<Component, ThinkingBlock>();
			const renderedBlocks: ThinkingBlock[] = [];
			const foldWithMessage = message.content.some(part =>
				(part.type === "text" && part.text.trim()) || (!fullscreen && part.type === "toolCall"));
			let inserted = 0;
			for (const run of this.timings.runs(message)) {
				if (!run.hasText && !run.active && run.ms === undefined) continue;
				const nativeSlot = slots[run.visibleBlocks];
				if (run.hasText && nativeSlot === undefined) continue;
				const body = run.hasText ? content.children[nativeSlot + inserted] : undefined;
				const inner = body instanceof MouseRegion ? mouseRegionChild(body) : undefined;
				if (inner instanceof Markdown && !markdownRestores.has(inner)) {
					markdownRestores.set(inner, styleAssistantMarkdown(inner, this.theme, getThinkingTheme(), 0, minimalThinking));
				}
				const block: ThinkingBlock = blocks.get(run.start) ?? new ThinkingBlock(
					this.theme, this.tui, hidden, () => this.selected === block, this.compact, canDeferMarkdown,
					() => this.groupTracker.markDirty(),
				);
				blocks.set(run.start, block);
				renderedBlocks.push(block);
				block.foldWithMessage = foldWithMessage;
				block.update(body, inner instanceof Markdown ? 0 : pad, run.active, run.ms);
				if (!body) {
					framed.set(block, block);
					const afterPrevious = (slots[run.visibleBlocks - 1] ?? -1) + 1 + inserted;
					const next = content.children[afterPrevious];
					const rows = [new Spacer(1), block];
					if (next && !(next instanceof Spacer)) rows.push(new Spacer(1));
					content.children.splice(afterPrevious, 0, ...rows);
					inserted += rows.length;
					continue;
				}
				this.latest = block;
				let region = regions.get(block);
				if (!region) {
					region = new MouseRegion(block, event => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						this.selected = block;
						block.setExpanded();
						this.groupTracker.markDirty();
						return { handled: true };
					});
					regions.set(block, region);
				}
				framed.set(region, block);
				// Pi separates blocks after thinking, but not when thinking follows text.
				if (content.children[nativeSlot + inserted - 1] instanceof Markdown) {
					content.children.splice(nativeSlot + inserted, 0, new Spacer(1));
					inserted++;
				}
				content.children[nativeSlot + inserted] = region;
			}
			if (renderedBlocks.length) {
				this.assistantThinking.set(component, renderedBlocks);
			} else {
				this.assistantThinking.delete(component);
			}
			if (framed.size || fullscreen) {
				let beforeText = true;
				for (const [i, child] of content.children.entries()) {
					if (!(child instanceof Spacer)) {
						if (!framed.has(child)) beforeText = false;
						continue;
					}
					const above = framed.get(content.children[i - 1]);
					const below = framed.get(content.children[i + 1]);
					const leading = beforeText && (below !== undefined || content.children[i + 1] instanceof Markdown);
					if (above || below || leading) content.children[i] = {
						render: width => {
							if (below?.suppressed || above?.showSelection(width) || below?.showSelection(width)) return EMPTY_LINES;
							// Keep Pi's spacer before reply text unless the viewport is short.
							const canTighten = below ? !below.isExpanded : this.tui.terminal.rows < 18;
							if (leading && (!above || above.suppressed) && canTighten &&
								this.isCompactGroupingActive() && this.groupTracker.omitLeadingSpace(component)) return EMPTY_LINES;
							return child.render(width);
						},
						invalidate() {},
					};
				}
			}
			if (fullscreen) {
				for (const child of content.children) {
					if (child instanceof Markdown && !markdownRestores.has(child)) {
						markdownRestores.set(child, styleAssistantMarkdown(child, this.theme, getAssistantTheme(), ASSISTANT_PAD_X));
					}
				}
			}
			this.groupTracker.markDirty();
		};
		const changeVisibility = (hide: boolean) => {
			hidden = hide;
			setHidden.call(component, false);
			if (this.enabled) {
				for (const block of blocks.values()) block.setHidden(hide);
				this.groupTracker.markDirty();
				this.onHideThinkingChange?.(hide);
			}
		};
		const changePad = (value: number) => { pad = value; setPad.call(component, value); };
		const originalRender = component.render;
		const originalHandleMouse = component.handleMouse;
		const plainAssistant = originalRender === AssistantMessageComponent.prototype.render;
		const plainContent = Container.prototype.render;
		const renderAssistant: Component["render"] = width => {
			// Pi leaves an empty assistant container before each tool-only message.
			if (plainAssistant && !content.children.length && content.render === plainContent &&
				component.children.length === 1 && component.children[0] === content) {
				return EMPTY_LINES;
			}
			const role = this.isCompactGroupingActive() && this.chat ? this.groupTracker.getRole(this.chat, component) : undefined;
			if (!role) return originalRender.call(component, width);
			if (role.kind === "follower") return role.group.expanded ? originalRender.call(component, width) : EMPTY_LINES;
			const raw = role.group.expanded ? originalRender.call(component, width) : undefined;
			return this.groupTracker.renderLeader(component, role.group, role.needsLeadSpacer, width, raw);
		};
		const handleMouseAssistant: typeof component.handleMouse = event => {
			if (this.isCompactGroupingActive() && this.chat) {
				const role = this.groupTracker.getRole(this.chat, component);
				if (role?.kind === "follower" && !role.group.expanded) return undefined;
				if (role?.kind === "leader") {
					const headerY = role.needsLeadSpacer ? 1 : 0;
					if (event.type === "click" && event.button === "left" && event.y === headerY) {
						this.groupTracker.setGroupExpanded(role.group, !role.group.expanded);
						return handledMouse(component, event);
					}
					if (!role.group.expanded || event.y <= headerY) return undefined;
					const offset = headerY + 1;
					return originalHandleMouse.call(component, { ...event, y: event.y - offset, height: event.height - offset });
				}
			}
			return originalHandleMouse.call(component, event);
		};
		component.updateContent = decorateContent;
		component.setOutputPad = changePad;
		component.setHideThinkingBlock = changeVisibility;
		component.render = renderAssistant;
		component.handleMouse = handleMouseAssistant;
		this.mounted.set(component, () => {
			for (const restore of markdownRestores.values()) restore();
			markdownRestores.clear();
			if (component.updateContent === decorateContent) component.updateContent = update;
			if (component.setOutputPad === changePad) component.setOutputPad = setPad;
			if (component.render === renderAssistant) component.render = originalRender;
			if (component.handleMouse === handleMouseAssistant) component.handleMouse = originalHandleMouse;
			if (component.setHideThinkingBlock === changeVisibility) {
				component.setHideThinkingBlock = setHidden;
				setHidden.call(component, hidden);
			}
		});
		setHidden.call(component, false);
		if (this.enabled) this.onHideThinkingChange?.(hidden);
	}
}

function getBaseMarkdownTheme(component: AssistantMessageComponent): MarkdownTheme {
	return (component as unknown as { markdownTheme: MarkdownTheme }).markdownTheme;
}

interface BashExecutionInternals {
	command: string;
	outputLines: string[];
	status: "running" | "complete" | "cancelled" | "error";
	exitCode: number | undefined;
	expanded: boolean;
	colorKey: "dim" | "bashMode";
	outputPad: number;
	truncationResult?: { truncated?: boolean };
	fullOutputPath?: string;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Hard-wrap shell output while preserving whitespace and grapheme boundaries.
function* wrapShellOutput(text: string, width: number): Iterable<string> {
	if (visibleWidth(text) <= width) {
		yield text;
		return;
	}
	if (/^[\x20-\x7e]+$/.test(text)) {
		for (let offset = 0; offset < text.length; offset += width) yield text.slice(offset, offset + width);
		return;
	}
	let start = 0;
	let columns = 0;
	for (const { segment, index } of graphemes.segment(text)) {
		const cells = visibleWidth(segment);
		if (columns + cells > width && index > start) {
			yield text.slice(start, index);
			start = index;
			columns = 0;
		}
		columns += cells;
	}
	if (start < text.length) yield text.slice(start);
}

interface ToolExecutionInternals {
	toolName?: string;
	updateDisplay?: () => void;
	isPartial?: boolean;
	argsPending?: boolean;
	expanded?: boolean;
	callRendererComponent?: Component;
	resultRendererComponent?: Component;
	imageComponents?: Component[];
	result?: { isError?: boolean; details?: unknown };
}

function isFailedTool(component: ToolExecutionComponent): boolean {
	const host = component as unknown as ToolExecutionInternals;
	if (host.result?.isError) return true;
	if (host.toolName === "Agent") {
		const details = host.result?.details;
		if (details && typeof details === "object" && (details as { status?: unknown }).status === "error") return true;
	}
	return false;
}

function isEmptyAssistant(component: Component): boolean {
	if (!(component instanceof AssistantMessageComponent)) return false;
	const message = (component as unknown as { lastMessage?: AssistantMessage }).lastMessage;
	if (!message) return true;
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) return false;
		if (part.type === "thinking" && part.thinking.trim()) return false;
	}
	const hasToolCalls = message.content.some(part => part.type === "toolCall");
	if (hasToolCalls) return message.stopReason !== "length";
	return message.stopReason !== "length" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

function handledMouse(component: Component, event: TuiMouseEvent) {
	return {
		handled: true as const,
		target: {
			component,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		},
	};
}

// Pi passes every renderer the same live theme proxy. Read its palette once
// per chat frame, but recheck it on every standalone component render.
class ToolFrame {
	grouping?: boolean;
	compact?: boolean;
	private checked = false;
	private theme?: Theme;
	private colors?: unknown;
	private name?: string;
	private mode?: TerminalColorMode;
	private version = 0;

	begin(compact: boolean, grouping: boolean) {
		this.compact = compact;
		this.grouping = grouping;
	}

	end() {
		this.compact = this.grouping = undefined;
		this.checked = false;
	}

	palette(theme: Theme): number {
		if (this.checked && theme === this.theme) return this.version;
		const { colors, name } = theme;
		const mode = theme.getColorMode();
		if (theme !== this.theme || colors !== this.colors || name !== this.name || mode !== this.mode) {
			this.version++;
			this.theme = theme;
			this.colors = colors;
			this.name = name;
			this.mode = mode;
		}
		this.checked = this.grouping !== undefined;
		return this.version;
	}
}

function decorateToolSpacing(
	component: ToolExecutionComponent,
	chat: Container,
	compact: () => boolean,
	isEmptyAssistantFn: (prev: Component) => boolean,
	groupingActive: () => boolean,
	groupTracker: CompactGroupTracker,
	frame: ToolFrame,
): () => void {
	const originalRender = component.render;
	const originalHandleMouse = component.handleMouse;
	const host = component as unknown as ToolExecutionInternals;
	let cached: { width: number; theme: Theme; palette: number; lines: readonly string[] } | undefined;
	let wasLive = host.isPartial && !isFailedTool(component);
	const originalUpdateDisplay = host.updateDisplay;
	const wrappedUpdateDisplay = originalUpdateDisplay
		? function(this: ToolExecutionComponent) {
			cached = undefined;
			// With streaming previews, a live tool is a group boundary. Its output
			// can change every frame without affecting any historical group.
			const live = host.isPartial && !isFailedTool(component);
			if (!live || !wasLive || groupTracker.groupsRunningTools()) groupTracker.markDirty();
			wasLive = live;
			return originalUpdateDisplay.call(this);
		}
		: undefined;
	if (wrappedUpdateDisplay) host.updateDisplay = wrappedUpdateDisplay;
	let hiddenRevision = -1;
	let strippedLead = false;
	let lastOrigHeight = 0;
	const renderTool: Component["render"] = width => {
		// During a synced frame, collapsed members stay invisible until the next plan.
		if (frame.grouping && hiddenRevision === groupTracker.planRevision) return EMPTY_LINES;
		const grouping = frame.grouping ?? groupingActive();
		if (grouping) {
			const role = groupTracker.getRole(chat, component);
			if (role?.kind === "follower") {
				if (!role.group.expanded) {
					hiddenRevision = groupTracker.planRevision;
					strippedLead = false;
					return EMPTY_LINES;
				}
				const raw = originalRender.call(component, width);
				lastOrigHeight = raw.length;
				if (role.needsLeadSpacer || raw[0] !== "") {
					strippedLead = false;
					return raw;
				}
				strippedLead = true;
				return raw.slice(1);
			}
			if (role?.kind === "leader") {
				if (!role.group.expanded) {
					strippedLead = false;
					return groupTracker.renderLeader(component, role.group, role.needsLeadSpacer, width);
				}
				const raw = originalRender.call(component, width);
				lastOrigHeight = raw.length;
				strippedLead = false;
				return groupTracker.renderLeader(component, role.group, role.needsLeadSpacer, width, raw);
			}
		}
		const isCompact = frame.compact ?? compact();
		if (cached && cached.width === width && !host.argsPending && !isCompact && cached.palette === frame.palette(cached.theme)) {
			strippedLead = false;
			lastOrigHeight = cached.lines.length;
			return cached.lines;
		}
		let raw = originalRender.call(component, width);
		lastOrigHeight = raw.length;
		const { callRendererComponent: call, resultRendererComponent: result } = host;
		if (grouping && host.isPartial && !host.expanded && raw.length === 3 && raw[0] === "" &&
			call instanceof ToolRows && !call.nativeBody && result instanceof ToolRows && !isFailedTool(component)) {
			const inline = result.inlinePreview(raw[1], width);
			if (inline) raw = ["", inline];
		}
		// Pi rebuilds the self-render container on updateDisplay. Keep only its
		// last folded Slate result. Native controls and images redraw independently.
		if (!isCompact && wrappedUpdateDisplay && originalRender === ToolExecutionComponent.prototype.render &&
			host.isPartial === false && host.expanded === false && host.imageComponents?.length === 0 &&
			call instanceof ToolRows && result instanceof ToolRows && call.staticTheme && call.staticTheme === result.staticTheme) {
			const theme = call.staticTheme;
			cached = { width, theme, palette: frame.palette(theme), lines: raw };
		}
		if (!isCompact || !raw.length || raw[0] !== "" || isFailedTool(component)) {
			strippedLead = false;
			return raw;
		}
		if (grouping) {
			strippedLead = groupTracker.omitLeadingSpace(component);
			return strippedLead ? raw.slice(1) : raw;
		}
		let idx = chat.children.indexOf(component) - 1;
		while (idx >= 0 && isEmptyAssistantFn(chat.children[idx])) idx--;
		const prev = idx >= 0 ? chat.children[idx] : undefined;
		if (!(prev instanceof ToolExecutionComponent) || isFailedTool(prev)) {
			strippedLead = false;
			return raw;
		}
		strippedLead = true;
		return raw.slice(1);
	};
	const handleMouseTool: typeof component.handleMouse = event => {
		if (groupingActive()) {
			const role = groupTracker.getRole(chat, component);
			if (role?.kind === "follower") {
				if (!role.group.expanded) return undefined;
				if (strippedLead) {
					return originalHandleMouse.call(component, { ...event, y: event.y + 1, height: lastOrigHeight || event.height + 1 });
				}
				return originalHandleMouse.call(component, event);
			}
			if (role?.kind === "leader") {
				const headerY = role.needsLeadSpacer ? 1 : 0;
				if (event.type === "click" && event.button === "left" && event.y === headerY) {
					groupTracker.setGroupExpanded(role.group, !role.group.expanded);
					return handledMouse(component, event);
				}
				if (!role.group.expanded) return undefined;
				if (event.y <= headerY) return undefined;
				const hadSpacer = groupTracker.getExpandedLeaderSpacerInfo(component);
				const origY = event.y - (headerY + 1) + (hadSpacer ? 1 : 0);
				return originalHandleMouse.call(component, { ...event, y: origY, height: lastOrigHeight || event.height });
			}
		}
		if (strippedLead) {
			return originalHandleMouse.call(component, { ...event, y: event.y + 1, height: lastOrigHeight || event.height + 1 });
		}
		return originalHandleMouse.call(component, event);
	};
	component.render = renderTool;
	component.handleMouse = handleMouseTool;
	return () => {
		if (component.render === renderTool) component.render = originalRender;
		if (component.handleMouse === handleMouseTool) component.handleMouse = originalHandleMouse;
		if (wrappedUpdateDisplay && host.updateDisplay === wrappedUpdateDisplay) host.updateDisplay = originalUpdateDisplay;
	};
}

function decorateBashExecution(
	component: BashExecutionComponent,
	theme: Theme,
	fullscreen: () => boolean,
	requestFrame?: () => void,
	compact: () => CompactConfig = () => DEFAULT_COMPACT_CONFIG,
): () => void {
	const originalRender = component.render;
	const originalInvalidate = component.invalidate;
	let cache: {
		width: number;
		full: boolean;
		compactEnabled: boolean;
		compactStreamPreview: boolean;
		themeName: string | undefined;
		colorMode: TerminalColorMode;
		themeColors: unknown;
		status: string;
		exitCode: number | undefined;
		expanded: boolean;
		expandKey: string;
		pad: number;
		lineCount: number;
		lastLine: string | undefined;
		rows: string[];
	} | undefined;

	let animation: ToolRailAnimation | undefined;
	let railColumn = -1;
	const layoutBash = (width: number): string[] => {
		if (width < 1) return [];
		const host = component as unknown as BashExecutionInternals;
		const full = fullscreen();
		const compactCfg = compact();
		const compactEnabled = compactCfg.enabled;
		const compactStreamPreview = compactCfg.streamingPreview;
		const running = host.status === "running";
		const failed = host.status === "error";
		const themeName = theme.name;
		const colorMode = theme.getColorMode();
		const themeColors = theme.colors;
		const lineCount = host.outputLines.length;
		const lastLine = lineCount > 0 ? host.outputLines[lineCount - 1] : undefined;
		const expandKey = host.expanded ? "" : keyText("app.tools.expand");
		if (
			cache &&
			cache.width === width &&
			cache.full === full &&
			cache.compactEnabled === compactEnabled &&
			cache.compactStreamPreview === compactStreamPreview &&
			cache.themeName === themeName &&
			cache.colorMode === colorMode &&
			cache.themeColors === themeColors &&
			cache.status === host.status &&
			cache.exitCode === host.exitCode &&
			cache.expanded === host.expanded &&
			cache.expandKey === expandKey &&
			cache.pad === host.outputPad &&
			cache.lineCount === lineCount &&
			cache.lastLine === lastLine
		) {
			return cache.rows;
		}
		animation = running ? (animation ?? new ToolRailAnimation()) : undefined;
		const statusColor = failed
			? "error"
			: host.status === "cancelled"
				? "warning"
				: running
					? "accent"
					: "borderMuted";
		const frame = running ? "│" : full ? theme.fg(statusColor, failed ? "┃" : "│") : "";
		let layout = toolRowLayout(width, full, host.outputPad, frame);
		if (layout.bodyWidth < 2 && width >= 2) layout = toolRowLayout(width, false, 0, "");
		railColumn = layout.railColumn;
		const prefix = layout.prefix;
		const prefixWidth = visibleWidth(prefix);
		const room = layout.bodyWidth;
		const glyphChar = running ? "▸ " : failed ? "✗ " : "✓ ";
		const glyph = running && railColumn >= 0 ? glyphChar : theme.fg(running ? toolActivityColor(theme) : failed ? "error" : "dim", glyphChar);
		const verb = running ? "Running" : "Ran";
		const cmdText = terminalText(host.command);
		const noCtx = host.colorKey === "dim" ? " · no context" : "";
		const title = `${glyph}${theme.style(`${verb} `, { fg: failed ? "error" : "toolTitle", bold: true })}${theme.fg("muted", "(user) ")}${theme.fg("toolTitle", singleLine(cmdText))}${noCtx ? theme.fg("muted", noCtx) : ""}`;
		const callLine = (line: string) => {
			const fitted = truncateToWidth(line, room);
			return prefix + (running ? paintPendingToolLine(fitted, room, theme) : fitted);
		};
		const rows: string[] = [
			"",
			callLine(title),
		];
		if (!compactEnabled || failed || host.expanded) {
			rows.push(callLine(`${theme.fg("dim", "$ ")}${highlightCommand(cmdText, "bash", theme)}`));
		}
		const outputCount = lastLine === "" ? lineCount - 1 : lineCount;
		if (outputCount > 0) {
			const hasPanelBg = (full || running) && hasBg(theme, "toolPendingBg");
			const panelBg = hasPanelBg ? theme.getBgAnsi("toolPendingBg") : "\x1b[49m";
			const paintLine = (text: string) => {
				const cells = visibleWidth(text);
				const gutter = cells + prefixWidth <= width ? prefix : "";
				const ink = theme.fg("toolOutput", cells <= width ? text : truncateToWidth(text, width));
				if (!hasPanelBg) return gutter + ink;
				const fill = " ".repeat(Math.max(0, room - cells));
				return `${gutter}${panelBg}${ink}${fill}\x1b[49m`;
			};
			if (host.expanded) {
				for (let i = 0; i < outputCount; i++) {
					for (const line of wrapShellOutput(terminalText(host.outputLines[i]), room)) rows.push(paintLine(line));
				}
			} else if (compactEnabled && running) {
				if (compactStreamPreview) {
					for (let i = outputCount - 1; i >= 0; i--) {
						const line = terminalText(host.outputLines[i]);
						if (line.trim().length > 0) {
							rows.push(paintLine(truncateToWidth(line, room)));
							break;
						}
					}
				}
			} else {
				let clipped = false;
				const pushPreview = (index: number) => {
					const line = terminalText(host.outputLines[index]);
					const preview = truncateToWidth(line, room);
					clipped ||= line !== preview;
					rows.push(paintLine(preview));
				};
				const pushHint = () => {
					const fullHint = expandKey ? `… more · ${expandKey}` : "… more";
					if (!expandKey || visibleWidth(fullHint) <= room) {
						rows.push(prefix + theme.fg("dim", truncateToWidth(fullHint, room)));
						return;
					}
					const shortHint = `… ${expandKey}`;
					const available = width - prefixWidth;
					if (visibleWidth(shortHint) <= available) rows.push(prefix + theme.fg("dim", shortHint));
					else if (visibleWidth(expandKey) <= available) rows.push(prefix + theme.fg("dim", expandKey));
					else if (visibleWidth(expandKey) <= width) rows.push(theme.fg("dim", expandKey));
					else rows.push(prefix + theme.fg("dim", truncateToWidth("… more", room)));
				};
				const tailOnly = compactEnabled && !failed;
				if (outputCount <= (tailOnly ? 3 : 5)) {
					for (let i = 0; i < outputCount; i++) pushPreview(i);
					if (clipped) pushHint();
				} else {
					if (!tailOnly) {
						pushPreview(0);
						pushPreview(1);
					}
					pushHint();
					for (let i = outputCount - 3; i < outputCount; i++) pushPreview(i);
				}
			}
		}
		if (failed && host.exitCode !== undefined) {
			rows.push(prefix + theme.fg("error", truncateToWidth(`exit code ${host.exitCode}`, room)));
		} else if (host.status === "cancelled") {
			rows.push(prefix + theme.fg("warning", truncateToWidth("Cancelled", room)));
		}
		if (host.truncationResult?.truncated && host.fullOutputPath) {
			rows.push(prefix + theme.fg("warning", truncateToWidth(`Full output · ${host.fullOutputPath}`, room)));
		}
		cache = {
			width, full, compactEnabled, compactStreamPreview, themeName, colorMode, themeColors,
			status: host.status, exitCode: host.exitCode, expanded: host.expanded, expandKey, pad: host.outputPad,
			lineCount, lastLine, rows,
		};
		return rows;
	};
	const renderBash: Component["render"] = width => {
		const rows = layoutBash(width);
		if (!animation || railColumn < 0 || !rows.length) return rows;
		requestFrame?.();
		return animation.render(rows, theme, activityPhase(), railColumn, 1);
	};
	const invalidateBash = () => {
		cache = undefined;
		originalInvalidate.call(component);
	};
	component.render = renderBash;
	component.invalidate = invalidateBash;
	return () => {
		if (component.render === renderBash) component.render = originalRender;
		if (component.invalidate === invalidateBash) component.invalidate = originalInvalidate;
	};
}
