import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI, ExtensionContext, KeybindingsManager, ToolExecutionEndEvent, ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import { footer, resolveThemeAlias, type SessionTokenStats, slateTheme, themeNames, workspacePath } from "./appearance.ts";
import { parseCompactConfig, resolveCompactArg, type CompactConfig } from "./compact.ts";
import { SlateEditor } from "./editor.ts";
import { watchGitDiff } from "./git-diff.ts";
import { SessionHeader } from "./header.ts";
import { projectPromptAttachments } from "./prompt-attachments.ts";
import { installPromptDisplay } from "./prompt-display.ts";
import { installSkillBrowser } from "./skill-browser.ts";
import { installSkillCommands } from "./skill-commands.ts";
import { installStickyPrompt, type StickyPromptController } from "./sticky-prompt.ts";
import { createTerminalTitle, isUserInteractionInput, parseTerminalTitleConfig } from "./terminal-title.ts";
import { ThinkingTimings, ThinkingTranscript } from "./thinking.ts";
import { extractStreamingToolSummary, ThinkingHeadingScanner, ToolActivity } from "./tool-activity.ts";
import { duration, markEmptyShellOutput, resolveToolRenderer, singleLine } from "./tools.ts";

const WORK_ENTRY = "pi-slate-ui:work-duration";
const DEFAULT_THEMES = new Set([undefined, "system", "dark", "light"]);
const THEME_PATHS = themeNames.map((name) => fileURLToPath(new URL(`../themes/${name}.json`, import.meta.url)));

function syncDefaultPalette(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const host = ctx.ui.theme;
	if (!DEFAULT_THEMES.has(host.name) || pi.getSettings().theme) return;
	const preferred = host.appearance === "light" ? themeNames[1] : themeNames[0];
	ctx.ui.setTheme(ctx.ui.getTheme(preferred) ?? slateTheme(host));
}

function hasTranscript(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
}

export default function slateUI(pi: ExtensionAPI): void {
	const promptDisplay = installPromptDisplay(pi);
	const skillCommands = installSkillCommands(pi);
	installSkillBrowser(pi, skillCommands);
	let tui: TUI | undefined;
	let toolFrame: ReturnType<typeof setTimeout> | undefined;
	function requestToolFrame() {
		if (toolFrame || !tui) return;
		toolFrame = setTimeout(() => {
			toolFrame = undefined;
			tui?.requestRender();
		}, 66);
		toolFrame.unref();
	}
	function cancelToolFrame() {
		clearTimeout(toolFrame);
		toolFrame = undefined;
	}
	let header: SessionHeader | undefined;
	let editor: SlateEditor | undefined;
	let stickyPrompt: StickyPromptController | undefined;
	let editorKeys: KeybindingsManager | undefined;
	let started: number | undefined;
	const activeTools = new ToolActivity();
	const thinkingScanner = new ThinkingHeadingScanner();
	let runtimeHideThinking = false;
	let lastSettingsHideThinking: boolean | undefined;
	function applyRuntimeHideThinking(hidden: boolean): void {
		runtimeHideThinking = hidden;
		if (hidden) {
			terminalTitle?.clearThinkingHeading();
		}
	}
	function syncThinkingVisibilityFromSettings(force = false): void {
		const settingsHidden = Boolean(pi.getSettings().hideThinkingBlock);
		if (!force && settingsHidden === lastSettingsHideThinking) return;
		lastSettingsHideThinking = settingsHidden;
		applyRuntimeHideThinking(settingsHidden);
	}
	let terminalTitle: ReturnType<typeof createTerminalTitle> | undefined;
	let titleInputUnsubscribe: (() => void) | undefined;
	let terminalTitleSessionId: string | undefined;
	let terminalTitleSessionStarted = false;
	const timings = new ThinkingTimings();
	let transcript: ThinkingTranscript | undefined;
	let compactSettings: CompactConfig | undefined;
	let compactOverride: CompactConfig | undefined;
	function readCompactSettings(): CompactConfig {
		const settings = pi.getSettings();
		return parseCompactConfig("compact" in settings ? settings.compact : undefined);
	}
	function getCompactConfig(): CompactConfig {
		return compactOverride ?? (compactSettings ??= readCompactSettings());
	}
	let gitDiff: ReturnType<typeof watchGitDiff> | undefined;
	let branchUnsubscribe: (() => void) | undefined;
	let cachedStats: {
		sessionId: string;
		leafId: string | null;
		entryCount: number;
		stats: SessionTokenStats;
	} | undefined;

	function addUsage(
		totals: SessionTokenStats,
		usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } | undefined,
	): void {
		if (!usage) return;
		if (typeof usage.input === "number" && Number.isFinite(usage.input)) totals.input += usage.input;
		if (typeof usage.output === "number" && Number.isFinite(usage.output)) totals.output += usage.output;
		if (typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead)) totals.cacheRead += usage.cacheRead;
		if (typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)) totals.cacheWrite += usage.cacheWrite;
		const totalCost = usage.cost?.total;
		if (typeof totalCost === "number" && Number.isFinite(totalCost)) totals.cost += totalCost;
	}

	function readSessionTokenStats(ctx: ExtensionContext): SessionTokenStats {
		const sm = ctx.sessionManager;
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		const entries = sm.getEntries();
		const entryCount = entries.length;
		if (
			cachedStats &&
			cachedStats.sessionId === sessionId &&
			cachedStats.leafId === leafId &&
			cachedStats.entryCount === entryCount
		) {
			return cachedStats.stats;
		}
		const stats: SessionTokenStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		for (const entry of entries) {
			if (entry.type === "usage") {
				addUsage(stats, entry.usage);
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				const usage = entry.message.usage;
				addUsage(stats, usage);
				if (usage) {
					const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
					if (promptTokens > 0 && Number.isFinite(promptTokens)) {
						stats.cacheHitRate = ((usage.cacheRead ?? 0) / promptTokens) * 100;
					}
				}
			} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
				addUsage(stats, entry.message.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsage(stats, entry.usage);
			}
		}
		cachedStats = { sessionId, leafId, entryCount, stats };
		return stats;
	}

	function disposeTitleInput(): void {
		titleInputUnsubscribe?.();
		titleInputUnsubscribe = undefined;
	}

	function bindTitleInput(ctx: ExtensionContext): void {
		if (!terminalTitle || titleInputUnsubscribe) return;
		titleInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
			if (isUserInteractionInput(data)) terminalTitle?.acknowledge();
		});
	}

	function initTerminalTitle(ctx: ExtensionContext, resetExisting: boolean, markSessionStarted: boolean): void {
		const sid = ctx.sessionManager.getSessionId();
		const settings = pi.getSettings();
		const config = parseTerminalTitleConfig("terminalTitle" in settings ? settings.terminalTitle : undefined);
		disposeTitleInput();
		if (resetExisting) {
			terminalTitle?.resetForSessionSwitch();
			terminalTitle = undefined;
		}
		terminalTitleSessionId = sid;
		terminalTitleSessionStarted = markSessionStarted;
		if (!config.enabled) {
			terminalTitle?.dispose();
			terminalTitle = undefined;
			return;
		}
		if (!terminalTitle) terminalTitle = createTerminalTitle(ctx, { config });
		if (tui) terminalTitle.attachTerminal(tui.terminal);
		bindTitleInput(ctx);
	}

	function ensureTerminalTitleForActivity(ctx: ExtensionContext): void {
		if (terminalTitleSessionId === ctx.sessionManager.getSessionId()) return;
		initTerminalTitle(ctx, true, false);
	}

	function syncLiveActivity(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		const thinkingSince = timings.thinkingSince;
		terminalTitle?.updateActivity({
			phase: activeTools.phase,
			summary: activeTools.summary,
			group: activeTools.group,
			thinking: thinkingSince !== undefined,
		});
		if (thinkingSince !== undefined) {
			ctx.ui.setWorkingMessage("Thinking…");
			editor?.setThinkingSince(thinkingSince, requestToolFrame);
			editor?.setActivity(undefined);
			return;
		}
		editor?.setThinkingSince();
		const phase = activeTools.phase;
		if (started === undefined && !phase) {
			ctx.ui.setWorkingMessage("Working");
			editor?.setActivity(undefined);
			return;
		}
		const label = phase ?? "Working";
		ctx.ui.setWorkingMessage(label);
		editor?.setActivity(label, started ?? performance.now());
	}

	function disposeGitWatchers() {
		branchUnsubscribe?.();
		branchUnsubscribe = undefined;
		gitDiff?.dispose();
		gitDiff = undefined;
	}

	function modelStatus(ctx: ExtensionContext): string {
		const model = ctx.model;
		if (!model) return "No model";
		const thinking = pi.getThinkingLevel();
		const suffix = thinking === "off" ? "" : ` (${thinking})`;
		return singleLine(`${model.name || model.id} · ${model.provider}${suffix}`);
	}

	function refreshContext(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		tui?.requestRender();
	}

	pi.registerToolRenderer((name, next) => resolveToolRenderer(name, next, () => tui?.mode !== "regular", requestToolFrame, getCompactConfig));
	pi.on("tool_call", (event, ctx) => {
		if (ctx.mode === "tui" && terminalTitle) activeTools.prepare(event);
	});
	pi.on("tool_result", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (terminalTitle) activeTools.result(event);
		return markEmptyShellOutput(event);
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		event.systemPromptOptions.promptGuidelines.push(
			"For shell and codemode steps, describe the action concisely (prefer a short task title, ~4-12 words or <=14 CJK chars) in the user's language. Use the tool's description field if available. For a shell command you author, a leading '# Summary: ...' comment supplies its UI title. For codemode use '// Summary: ...', after the optional first-line @options directive. Preserve supplied verbatim commands and required shell directives.",
		);
	});
	pi.on("resources_discover", (_event, ctx) => ctx.mode === "tui" ? { themePaths: THEME_PATHS } : undefined);

	pi.registerEntryRenderer<{ ms: number; aborted: boolean }>(WORK_ENTRY, (entry, _options, theme) => {
		const data = entry.data;
		if (!data || !Number.isFinite(data.ms) || data.ms < 0) return new Text("", 0, 0);
		const pad = tui?.mode === "regular" ? 0 : 2;
		const styled = data.aborted
			? theme.fg("warning", "⊘ ") + theme.fg("dim", `Interrupted after ${duration(data.ms)}`)
			: theme.fg("dim", `· Worked for ${duration(data.ms)}`);
		return new Text(styled, pad, 0);
	});

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		disposeGitWatchers();
		cachedStats = undefined;
		compactSettings = readCompactSettings();
		const sid = ctx.sessionManager.getSessionId();
		const samePendingSession =
			terminalTitleSessionId === sid &&
			!terminalTitleSessionStarted;
		// An earlier session_start handler may already have submitted (or finished) a prompt.
		const welcome = started === undefined && (event.reason === "startup" || event.reason === "new") && !hasTranscript(ctx);
		if (started === undefined) {
			activeTools.clear();
			thinkingScanner.reset();
			if (event.reason === "startup" || event.reason === "reload") {
				syncThinkingVisibilityFromSettings(true);
			} else {
				syncThinkingVisibilityFromSettings(lastSettingsHideThinking === undefined);
			}
			editor?.setActivity(undefined);
			if (samePendingSession) {
				terminalTitleSessionStarted = true;
				bindTitleInput(ctx);
			} else {
				initTerminalTitle(ctx, true, true);
			}
		} else {
			terminalTitleSessionStarted = true;
			bindTitleInput(ctx);
		}
		syncDefaultPalette(pi, ctx);
		ctx.ui.setWorkingIndicator({ frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], intervalMs: 80 });
		ctx.ui.setWorkingMessage("Working");
		ctx.ui.setHiddenThinkingLabel("Thought");
		const location = { directory: workspacePath(ctx.cwd), branch: "", diff: "" };
		const model = () => modelStatus(ctx);
		let branch = "";
		function showLocation(diff: string) {
			if (location.branch === branch && location.diff === diff) return;
			if (tui?.mode === "regular" && header && !header.canUpdateLocation()) return;
			location.branch = branch;
			location.diff = diff;
			header?.invalidate();
			tui?.requestRender();
		}
		const watcher = watchGitDiff(ctx.cwd, () => branch, showLocation, {
			isVisible: () => tui?.mode !== "regular" || (header?.canUpdateLocation() ?? true),
		});
		gitDiff = watcher;

		ctx.ui.setHeader((instance, theme) => {
			transcript?.dispose();
			transcript = new ThinkingTranscript(pi, instance, theme, (message, id) => {
				const displayText = id ? promptDisplay.get(id) : promptDisplay.getLive(message);
				const attachments = Array.isArray(message.content) && message.content.some(part => part.type === "image")
					? projectPromptAttachments(message.content, displayText) : undefined;
				return { displayText, attachments, invocation: displayText?.match(/^\/\S+/u)?.[0] };
			}, requestToolFrame, skillCommands, timings, getCompactConfig, hide => applyRuntimeHideThinking(hide));
			transcript.restore(ctx.sessionManager);
			const sessionHeader = new SessionHeader(instance, theme, {
				dispose: () => {
					if (header === sessionHeader) header = undefined;
				},
				beforeRender: () => {
					syncThinkingVisibilityFromSettings(false);
					stickyPrompt?.sync();
					transcript?.prepare(header);
				},
				location: () => location,
				keys: () => editorKeys,
				model,
				canNavigate: () => !!editor?.focused && !editor.getText() && !editor.isShowingAutocomplete(),
				open: command => editor?.onSubmit?.(command),
			}, welcome);
			header = sessionHeader;
			return sessionHeader;
		});

		ctx.ui.setEditorComponent((instance, editorTheme, keybindings) => {
			stickyPrompt?.dispose();
			stickyPrompt = installStickyPrompt(instance, () => ctx.ui.theme);
			cancelToolFrame();
			tui = instance;
			terminalTitle?.attachTerminal(instance.terminal);
			editorKeys = keybindings;
			editor = new SlateEditor(instance, editorTheme, keybindings, () => ctx.ui.theme,
				data => (header?.handleWelcomeInput(data) ?? false) ||
					(!editor?.getText() && (transcript?.handleKey(data, keybindings) ?? false)),
				current => { if (header?.isWelcome && current.getText()) header.setWelcome(false); },
				() => header?.hasSelection ?? false,
				() => header?.clearSelection(),
				skillCommands.tokens, skillCommands.hint,
			);
			if (started !== undefined) syncLiveActivity(ctx);
			return editor;
		});

		ctx.ui.setFooter((instance, theme, data) => {
			branchUnsubscribe?.();
			function updateBranch() {
				const next = singleLine(data.getGitBranch() ?? "");
				if (next === branch) return;
				branch = next;
				showLocation("");
				watcher.refresh();
			}
			branchUnsubscribe = data.onBranchChange(updateBranch);
			updateBranch();

			let lastName: string | undefined;
			let queued = false;
			function restorePaletteAfterHostReload() {
				syncThinkingVisibilityFromSettings(false);
				stickyPrompt?.sync();
				if (theme.name === lastName || queued) return;
				lastName = theme.name;
				if (!DEFAULT_THEMES.has(lastName)) return;
				queued = true;
				queueMicrotask(() => {
					queued = false;
					if (tui === instance) {
						syncDefaultPalette(pi, ctx);
					}
				});
			}
			const component = footer(instance, theme, data, {
				keys: () => editorKeys,
				welcome: () => header?.isWelcome ?? false,
				completing: () => editor?.isShowingCommandMenu() ?? false,
				location: () => location,
				usage: () => ctx.getContextUsage(),
				model,
				modelName: () => ctx.model ? singleLine(ctx.model.name || ctx.model.id) : "No model",
				thinking: () => pi.getThinkingLevel(),
				tokenStats: () => readSessionTokenStats(ctx),
				syncPalette: restorePaletteAfterHostReload,
			});
			return {
				...component,
				dispose: () => {
					branchUnsubscribe?.();
					branchUnsubscribe = undefined;
					watcher.dispose();
					if (gitDiff === watcher) gitDiff = undefined;
				},
			};
		});
		refreshContext(ctx);
	});

	pi.on("session_info_changed", () => terminalTitle?.onSessionInfoChanged());
	pi.on("message_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.message.role === "user") transcript?.startUserMessage(event.message, header);
		if (event.message.role === "assistant") {
			timings.resetMessage();
			thinkingScanner.reset();
			transcript?.prepare(header);
		}
	});
	pi.on("message_update", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		const previousStart = timings.thinkingSince;
		const ame = event.assistantMessageEvent;
		timings.updateMessage(event.message, ame);
		if (timings.thinkingSince !== previousStart) syncLiveActivity(ctx);
		if (terminalTitle) {
			const content = Array.isArray(event.message.content) ? event.message.content : undefined;
			if (ame.type === "thinking_delta" || ame.type === "thinking_end") {
				transcript?.prepare(header);
				syncThinkingVisibilityFromSettings(false);
				if (terminalTitle.needsThinkingHeading()) {
					const part = content?.[ame.contentIndex];
					if (part?.type === "thinking" && part.thinking) {
						if (runtimeHideThinking) {
							thinkingScanner.skip(ame.contentIndex, part.thinking, ame.type === "thinking_end");
						} else {
							const heading = thinkingScanner.push(
								ame.contentIndex,
								part.thinking,
								ame.type === "thinking_end",
							);
							if (heading) terminalTitle.onThinkingHeading(heading);
						}
					}
				}
			} else if (ame.type === "toolcall_delta" || ame.type === "toolcall_end") {
				const part = ame.type === "toolcall_end" ? ame.toolCall : content?.[ame.contentIndex];
				if (part?.type === "toolCall") {
					const summary = extractStreamingToolSummary(part.name, part.arguments, ame.type === "toolcall_end");
					if (summary) terminalTitle.onStreamingSummary(summary);
				}
			}
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
		terminalTitle?.onAssistantMessageEnd(event.message.stopReason);
		const wasThinking = timings.thinkingSince !== undefined;
		timings.updateMessage(event.message, "message_end");
		if (wasThinking) syncLiveActivity(ctx);
	});
	function onToolActivity(event: ToolExecutionStartEvent | ToolExecutionEndEvent, ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		const nested = event.parentToolCallId !== undefined;
		if (nested && !terminalTitle) return;
		if (event.type === "tool_execution_start") activeTools.start(event, !!terminalTitle);
		else if (!activeTools.end(event)) return;
		if (nested) {
			terminalTitle?.updateActivity({
				phase: activeTools.phase,
				summary: activeTools.summary,
				group: activeTools.group,
				thinking: timings.thinkingSince !== undefined,
			});
			return;
		}
		syncLiveActivity(ctx);
	}
	pi.on("tool_execution_start", onToolActivity);
	pi.on("tool_execution_end", onToolActivity);
	pi.on("ui_prompt_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		ensureTerminalTitleForActivity(ctx);
		terminalTitle?.onPromptStart(event);
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (ctx.mode === "tui") terminalTitle?.onPromptEnd();
	});
	pi.on("session_before_compact", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ensureTerminalTitleForActivity(ctx);
		terminalTitle?.onCompactionStart();
	});
	pi.on("session_compact", (event, ctx) => {
		if (ctx.mode === "tui") terminalTitle?.onCompactionEnd({ reason: event.reason, aborted: false });
		refreshContext(ctx);
	});
	pi.on("session_compact_failed", (event, ctx) => {
		if (ctx.mode === "tui") terminalTitle?.onCompactionEnd({ reason: event.reason, aborted: event.aborted, error: !event.aborted });
	});
	pi.on("input", (_event, ctx) => {
		if (ctx.mode === "tui") terminalTitle?.acknowledge();
	});
	pi.on("turn_end", (event, ctx) => {
		if (ctx.mode === "tui" && event.message.role === "assistant") {
			timings.save(pi, event.message, event.messageEntryId);
			tui?.requestRender();
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		header?.setWelcome(false);
		if (started === undefined) {
			started = performance.now();
			thinkingScanner.reset();
			ensureTerminalTitleForActivity(ctx);
			terminalTitle?.onAgentStart();
		}
		syncLiveActivity(ctx);
		tui?.requestRender();
	});
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		gitDiff?.refresh();
		const start = started;
		started = undefined;
		activeTools.clear();
		thinkingScanner.reset();
		timings.resetMessage();
		terminalTitle?.onAgentSettled(event.aborted);
		syncLiveActivity(ctx);
		if (start !== undefined) {
			pi.appendEntry(WORK_ENTRY, { ms: Math.round(performance.now() - start), aborted: event.aborted });
		}
		refreshContext(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		header?.setWelcome(!hasTranscript(ctx) && !editor?.getText());
		refreshContext(ctx);
	});
	pi.on("model_select", (_event, ctx) => refreshContext(ctx));
	pi.on("thinking_level_select", (_event, ctx) => {
		if (ctx.mode === "tui") tui?.requestRender();
	});
	pi.on("session_shutdown", () => {
		disposeTitleInput();
		terminalTitle?.dispose();
		terminalTitle = undefined;
		terminalTitleSessionId = undefined;
		terminalTitleSessionStarted = false;
		cancelToolFrame();
		disposeGitWatchers();
		header?.dispose();
		header = undefined;
		stickyPrompt?.dispose();
		stickyPrompt = undefined;
		transcript?.dispose();
		transcript = undefined;
		timings.resetMessage();
		tui = undefined;
		editor?.setActivity(undefined);
		editor = undefined;
		editorKeys = undefined;
		started = undefined;
		activeTools.clear();
		thinkingScanner.reset();
		runtimeHideThinking = false;
		lastSettingsHideThinking = undefined;
		cachedStats = undefined;
		compactSettings = undefined;
		compactOverride = undefined;
	});

	pi.registerCommand("ui-compact", {
		description: "Toggle compact output stream mode",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const action = resolveCompactArg(args);
			if (!action) {
				ctx.ui.notify("Choose /ui-compact, /ui-compact on, or /ui-compact off", "warning");
				return;
			}
			const current = getCompactConfig();
			const enabled = action === "toggle" ? !current.enabled : action === "on";
			compactOverride = { ...current, enabled };
			transcript?.invalidateAll();
			stickyPrompt?.sync();
			tui?.requestRender();
			ctx.ui.notify(enabled ? "Compact output enabled" : "Compact output disabled", "info");
		},
	});

	pi.registerCommand("ui-theme", {
		description: "Switch the Slate UI palette",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const raw = args.trim() || await ctx.ui.select("Slate UI palette", ["auto", "dark", "light"]);
			if (!raw) return;
			const requested = resolveThemeAlias(raw);
			if (!requested) {
				ctx.ui.notify("Choose /ui-theme auto, dark, light, or system", "warning");
				return;
			}
			let choice: string | ReturnType<typeof slateTheme>;
			if (requested === "auto") {
				choice = "system";
			} else {
				const name = `slate-${requested}`;
				choice = ctx.ui.getTheme(name) ? name : slateTheme(ctx.ui.theme, requested);
			}
			const result = ctx.ui.setTheme(choice);
			stickyPrompt?.sync();
			if (!result.success) ctx.ui.notify(result.error ?? "Unable to switch the palette", "error");
		},
	});
}
