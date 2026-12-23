import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { ToolCallArgumentsStream } from "@earendil-works/pi-ai/utils/streaming-json";
import { hyperlink, truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import slateUI from "../src/index.ts";
import {
	createTerminalTitle,
	formatTerminalTitle,
	isUserInteractionInput,
	parseTerminalTitleConfig,
	readAppTitle,
	type TerminalTitleConfig,
} from "../src/terminal-title.ts";
import {
	extractStreamingToolSummary,
	extractThinkingHeading,
	ThinkingHeadingScanner,
	ToolActivity,
	toolGroupLabel,
} from "../src/tool-activity.ts";
import { toolStepSummary } from "../src/tools.ts";

test("step summaries share the transcript's explicit fields and script directives only", () => {
	const command = "# Summary: Check types\nnpm run check";
	assert.equal(toolStepSummary("bash", { command, description: "Build", summary: "Test" }), "Build");
	assert.equal(toolStepSummary("powershell", { command, description: "  ", summary: "Test" }), "Test");
	assert.equal(toolStepSummary("bg_run", { command }), "Check types");
	assert.equal(toolStepSummary("codemode", { code: "// @options: {}\n// Summary: 运行测试\nreturn 1" }), "运行测试");
	assert.equal(toolStepSummary("Agent", { description: "Review", prompt: "private" }), "Review");
	for (const name of ["Agent", "read", "bash", "codemode", "plugin"]) {
		assert.equal(toolStepSummary(name, {
			description: {}, summary: 42, prompt: "private", path: "/private", query: "private",
			command: "echo private\n# Summary: too late", code: "return 'private'",
		}), "");
	}
	assert.equal(toolStepSummary("bash", null), "");
	const link = hyperlink("Read docs", "https://private.example/" + "a".repeat(600));
	assert.equal(toolStepSummary("plugin", { description: link }), "Read docs");
});

test("parseTerminalTitleConfig handles booleans, objects, and invalid fields", () => {
	const defaults: TerminalTitleConfig = {
		enabled: true,
		layout: "action-first",
		persistOutcome: "all",
		glyphs: "none",
	};
	assert.deepEqual(parseTerminalTitleConfig(undefined), defaults);
	assert.deepEqual(parseTerminalTitleConfig(true), defaults);
	assert.deepEqual(parseTerminalTitleConfig(false), { ...defaults, enabled: false });
	assert.deepEqual(parseTerminalTitleConfig({ enabled: false }), { ...defaults, enabled: false });
	assert.deepEqual(parseTerminalTitleConfig("invalid"), defaults);
	assert.deepEqual(parseTerminalTitleConfig(["action-only"]), defaults);
	assert.deepEqual(
		parseTerminalTitleConfig({ layout: "context-first", persistOutcome: "attention", glyphs: "unicode" }),
		{ enabled: true, layout: "context-first", persistOutcome: "attention", glyphs: "unicode" },
	);
	assert.deepEqual(
		parseTerminalTitleConfig({ layout: "bogus", persistOutcome: 42, glyphs: null }),
		defaults,
	);
});

test("formatTerminalTitle enforces soft primary budgets, clause condensing, and 80-cell cap", () => {
	const state = { kind: "summary" as const, text: "检查配置并运行集成测试" };
	const anchor = "fix-oauth-refresh";
	const actionFirst = formatTerminalTitle(state, anchor, {
		enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode",
	});
	const contextFirst = formatTerminalTitle(state, anchor, {
		enabled: true, layout: "context-first", persistOutcome: "all", glyphs: "unicode",
	});
	const actionOnly = formatTerminalTitle(state, anchor, {
		enabled: true, layout: "action-only", persistOutcome: "all", glyphs: "unicode",
	});
	assert.ok(visibleWidth(actionFirst) <= 80);
	assert.ok(visibleWidth(contextFirst) <= 80);
	assert.ok(visibleWidth(actionOnly) <= 80);
	// Within the 44-cell soft tab budget, the full Chinese subtask title stays intact.
	assert.equal(actionFirst, "● 检查配置并运行集成测试 · fix-oauth-refresh");
	assert.equal(contextFirst, "● fix-oauth-refresh · 检查配置并运行集成测试");
	assert.equal(actionOnly, "● 检查配置并运行集成测试");
	// Longer multi-clause summaries condense at a natural clause boundary before falling back to hard clipping.
	const longZh = formatTerminalTitle(
		{ kind: "summary", text: "测量长会话中连续工具重绘开销，并核对脚本是否覆盖" },
		anchor,
		{ enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode" },
	);
	assert.equal(longZh, "● 测量长会话中连续工具重绘开销 · fix-oauth-refresh");
	const longEn = formatTerminalTitle(
		{ kind: "summary", text: "Update terminal title state machine and verify PTY scenarios" },
		anchor,
		{ enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode" },
	);
	assert.equal(longEn, "● Update terminal title state… · fix-oauth-refresh");
	const longEnClause = formatTerminalTitle(
		{ kind: "summary", text: "Check layout logic and verify every edge case" },
		anchor,
		{ enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode" },
	);
	assert.equal(longEnClause, "● Check layout logic · fix-oauth-refresh");
	const longContextFirst = formatTerminalTitle(
		{ kind: "summary", text: "检查配置并运行集成测试和端到端测试" },
		"very-long-session-name-anchor",
		{ enabled: true, layout: "context-first", persistOutcome: "all", glyphs: "unicode" },
	);
	assert.ok(longContextFirst.startsWith("● very-long-ses… · "), longContextFirst);
	for (const width of [20, 28, 36, 44, 80]) {
		assert.ok(visibleWidth(truncateToWidth(longZh, width, "…")) <= width);
		assert.ok(visibleWidth(truncateToWidth(longContextFirst, width, "…")) <= width);
	}
	// Empty anchor drops the separator.
	assert.equal(
		formatTerminalTitle({ kind: "thinking", text: "Thinking" }, "", {
			enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode",
		}),
		"◇ Thinking",
	);
	// Short combined title (<= 36 cells) skips primary truncation.
	assert.equal(
		formatTerminalTitle({ kind: "summary", text: "Build" }, "pi-slate-ui", {
			enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode",
		}),
		"● Build · pi-slate-ui",
	);
	// Glyph modes.
	assert.equal(
		formatTerminalTitle({ kind: "working", text: "Working" }, "proj", {
			enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "attention",
		}),
		"Working · proj",
	);
	assert.equal(
		formatTerminalTitle({ kind: "blocked", text: "Confirm" }, "proj", {
			enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "attention",
		}),
		"◆ Confirm · proj",
	);
	assert.equal(
		formatTerminalTitle({ kind: "error", text: "Error" }, "proj", {
			enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "none",
		}),
		"Error · proj",
	);
	// Wide Emoji + CJK title stays within 80 cells.
	const wide = formatTerminalTitle(
		{ kind: "summary", text: "🔧界".repeat(50) },
		"very-long-session-name-".repeat(4),
		{ enabled: true, layout: "action-first", persistOutcome: "all", glyphs: "unicode" },
	);
	assert.ok(visibleWidth(wide) <= 80);
});

test("isUserInteractionInput ignores non-interaction terminal sequences and accepts real input", () => {
	assert.equal(isUserInteractionInput(""), false);
	assert.equal(isUserInteractionInput("\x1b[27;1:3u"), false); // Kitty key release (Escape)
	assert.equal(isUserInteractionInput("\x1b[97;1:3u"), false); // Kitty key release ('a')
	assert.equal(isUserInteractionInput("\x1b[I"), false); // Focus in
	assert.equal(isUserInteractionInput("\x1b[O"), false); // Focus out
	assert.equal(isUserInteractionInput("\x1b]11;rgb:0000/0000/0000\x1b\\"), false); // OSC reply
	assert.equal(isUserInteractionInput("\x1b[?62;22c"), false); // DA1 reply
	assert.equal(isUserInteractionInput("\x1b[12;34R"), false); // CPR reply
	assert.equal(isUserInteractionInput("\x1b[8;40;120t"), false); // Window size reply
	assert.equal(isUserInteractionInput("\x1b[<35;10;5M"), false); // SGR mouse motion
	assert.equal(isUserInteractionInput("\x1b[<0;10;5m"), false); // SGR mouse release

	assert.equal(isUserInteractionInput("a"), true);
	assert.equal(isUserInteractionInput("\r"), true);
	assert.equal(isUserInteractionInput("\x1b"), true);
	assert.equal(isUserInteractionInput("\x1b[27;1:1u"), true); // Kitty Escape press
	assert.equal(isUserInteractionInput("\x1b[<0;10;5M"), true); // SGR mouse press
});

function fixture(
	t: TestContext,
	opts: string | { prefix?: string; config?: Partial<TerminalTitleConfig>; sessionName?: string } = {},
) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	t.mock.method(performance, "now", () => Date.now());
	const prefix = typeof opts === "string" ? opts : (opts.prefix ?? "π");
	// Show state transitions even when the task text stays the same.
	const config = { glyphs: "unicode" as const, ...(typeof opts === "object" ? opts.config : undefined) };
	let name: string | undefined = typeof opts === "object" ? opts.sessionName : undefined;
	const writes: string[] = [];
	const original = (text: string) => { writes.push(text); };
	const terminal = { setTitle: original };
	const title = createTerminalTitle({
		ui: { setTitle: (text: string) => terminal.setTitle(text) },
		sessionManager: { getSessionName: () => name, getCwd: () => "/tmp/project" },
	} as unknown as ExtensionContext, { prefix, config });
	const activity = new ToolActivity();
	let thinking = false;
	const sync = () => title.updateActivity({ phase: activity.phase, summary: activity.summary, group: activity.group, thinking });
	function beginRun() {
		title.onAgentStart();
		sync();
	}
	function start(id: string, toolName: string, summary?: string, parentToolCallId?: string) {
		activity.start({ type: "tool_execution_start", toolCallId: id, toolName, args: { summary }, parentToolCallId }, true);
		sync();
	}
	function end(id: string, toolName: string, parentToolCallId?: string) {
		if (activity.end({ toolCallId: id, toolName, parentToolCallId, result: {} })) sync();
	}
	function setThinking(value: boolean) {
		thinking = value;
		sync();
	}
	return {
		title, activity, beginRun, start, end, setThinking, sync, writes, terminal, original,
		tick: (ms: number) => t.mock.timers.tick(ms),
		rename(value: string, notify = true) {
			name = value;
			terminal.setTitle(`${prefix} - ${value} - project`);
			if (notify) title.onSessionInfoChanged();
		},
		setName(value: string | undefined) {
			name = value;
		},
	};
}

test("titles stay single-line, control-free, and within 80 cells after truncation", (t) => {
	const { beginRun, start, writes } = fixture(t);
	beginRun();
	start("a", "plugin", "\x1b[31m检查\x1b[0m\r\n\x1b]0;secret\x07API\u2028\u202e" + "🔧界".repeat(50));
	assert.match(writes[0], /^● 检查 API (?:🔧界)*🔧?… · project$/u);
	assert.ok(visibleWidth(writes[0]) <= 80);
});

test("hidden and credential-bearing summaries fall back to a safe action or readable sibling", (t) => {
	const { beginRun, start, end, writes, tick } = fixture(t);
	beginRun();
	for (const summary of [
		"API_KEY=private", "Send Bearer private", "Visit https://user:private@example.org",
		"Login --password private", "Query --api-key private", "\u200b", "\u200c\u200d\u2060", "\u200b \u200b",
	]) {
		start("a", "bash", summary);
		tick(250);
		end("a", "bash");
	}
	start("a", "bash", "\u200b");
	start("b", "read", "🧑‍💻 Read docs");
	tick(250);
	assert.deepEqual(writes, ["● Running shell · project", "● 🧑‍💻 Read docs · project"]);
});

test("parallel churn cannot postpone a long-running tool's title beyond the first window", (t) => {
	const { beginRun, start, end, writes, tick } = fixture(t);
	beginRun();
	start("long", "bash");
	tick(40);
	start("a", "read");
	tick(40);
	start("b", "read");
	tick(19);
	assert.deepEqual(writes, []);
	tick(1);
	assert.deepEqual(writes, ["● Running 3 tools · project"]);
	end("b", "read");
	tick(40);
	end("a", "read");
	tick(209);
	assert.deepEqual(writes, ["● Running 3 tools · project"]);
	tick(1);
	assert.deepEqual(writes, ["● Running 3 tools · project", "● Running shell · project"]);
});

test("rapid annotated tool storm enforces 3s minimum task dwell to eliminate flashes", (t) => {
	const { beginRun, start, end, writes, tick } = fixture(t);
	beginRun();
	start("1", "bash", "Step 1");
	assert.deepEqual(writes, ["● Step 1 · project"]);
	tick(80);
	end("1", "bash");
	start("2", "bash", "Step 2");
	tick(80);
	end("2", "bash");
	start("3", "bash", "Step 3");
	tick(2839);
	assert.deepEqual(writes, ["● Step 1 · project"]);
	tick(1);
	assert.deepEqual(writes, ["● Step 1 · project", "● Step 3 · project"]);
});

test("state priority orders blocked > compacting > latched task (glyph decoupled) > Thinking/phase/Working > resting", (t) => {
	const { title, beginRun, start, setThinking, writes, tick } = fixture(t);
	beginRun();
	setThinking(true);
	tick(100);
	assert.equal(writes.at(-1), "◇ Thinking · project");

	// First concrete task upgrades from Thinking immediately (0ms), keeping ◇ glyph while thinking.
	start("a", "bash", "Build");
	assert.equal(writes.at(-1), "◇ Build · project");

	// Flipping thinking -> active uses 400ms glyph dwell and preserves the latched task text.
	setThinking(false);
	tick(399);
	assert.equal(writes.at(-1), "◇ Build · project");
	tick(1);
	assert.equal(writes.at(-1), "● Build · project");

	setThinking(true);
	tick(400);
	assert.equal(writes.at(-1), "◇ Build · project");

	title.onCompactionStart();
	tick(250);
	assert.equal(writes.at(-1), "↻ Compacting · project");

	// Blocked bypasses dwell and coalescing immediately (0ms), exposing only the dialog type.
	title.onPromptStart({ kind: "confirm", title: "Allow deploy?\nsecret-details" });
	assert.equal(writes.at(-1), "◆ Confirm · project");

	// Exiting blocked returns immediately (0ms) to the next highest state.
	title.onPromptEnd();
	assert.equal(writes.at(-1), "↻ Compacting · project");

	title.onCompactionEnd({ reason: "threshold", aborted: false });
	assert.equal(writes.at(-1), "◇ Build · project");

	setThinking(false);
	tick(400);
	assert.equal(writes.at(-1), "● Build · project");
});

test("blocked prompt never exposes dialog text and uses static kind labels only", (t) => {
	const { title, writes } = fixture(t);
	title.onPromptStart({ kind: "confirm", title: "API_KEY=secret" });
	assert.equal(writes.at(-1), "◆ Confirm · project");
	title.onPromptStart({ kind: "select", title: "Run cat /tmp/test?" });
	assert.equal(writes.at(-1), "◆ Select · project");
	title.onPromptStart({ kind: "input", title: "Enter secret token" });
	assert.equal(writes.at(-1), "◆ Input · project");
	title.onPromptStart({ kind: "editor", title: "Edit /etc/hosts" });
	assert.equal(writes.at(-1), "◆ Input · project");
	title.onPromptStart({ kind: "custom", title: "Custom private prompt" });
	assert.equal(writes.at(-1), "◆ Waiting · project");
	title.onPromptEnd();
	assert.equal(writes.at(-1), "π - project");
});

test("length stopReason and provider-initiated aborted are distinguished and retried successes override them", (t) => {
	const all = fixture(t, { config: { persistOutcome: "all", glyphs: "unicode" } });
	// Unrecovered truncation -> ✗ Truncated.
	all.beginRun();
	all.title.onAssistantMessageEnd("length");
	all.title.onAgentSettled(false);
	assert.equal(all.writes.at(-1), "✗ Truncated · project");
	all.title.acknowledge();
	assert.equal(all.writes.at(-1), "π - project");

	// Provider-initiated abort -> ⊘ Interrupted even when agent_settled.aborted is false.
	all.beginRun();
	all.title.onAssistantMessageEnd("aborted");
	all.title.onAgentSettled(false);
	assert.equal(all.writes.at(-1), "⊘ Interrupted · project");
	all.title.acknowledge();

	// Subsequent successful retry overrides length, aborted, and error.
	for (const prior of ["length", "aborted", "error"] as const) {
		all.beginRun();
		all.title.onAssistantMessageEnd(prior);
		all.title.onAssistantMessageEnd("stop");
		all.title.onAgentSettled(false);
		assert.equal(all.writes.at(-1), "✓ Done · project");
		all.title.acknowledge();
	}
});

test("persistOutcome controls Truncated persistence and attention glyph mode", (t) => {
	const attention = fixture(t, { config: { persistOutcome: "attention", glyphs: "attention" } });
	attention.beginRun();
	attention.title.onAssistantMessageEnd("length");
	attention.title.onAgentSettled(false);
	assert.equal(attention.writes.at(-1), "✗ Truncated · project");
	attention.title.acknowledge();
	assert.equal(attention.writes.at(-1), "π - project");
});

test("persistOutcome none restores immediately on Truncated", (t) => {
	const none = fixture(t, { config: { persistOutcome: "none" } });
	none.beginRun();
	none.start("a", "bash", "Build");
	none.title.onAssistantMessageEnd("length");
	none.title.onAgentSettled(false);
	assert.equal(none.writes.at(-1), "π - project");
});

test("auto-compaction failures and cancellations during a run update runOutcome while retry can recover", (t) => {
	const { title, beginRun, writes, tick } = fixture(t);
	// Threshold compaction cancelled -> ⊘ Interrupted.
	beginRun();
	title.onAssistantMessageEnd("stop");
	title.onCompactionStart();
	tick(100);
	assert.equal(writes.at(-1), "↻ Compacting · project");
	title.onCompactionEnd({ reason: "threshold", aborted: true });
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "⊘ Interrupted · project");
	title.acknowledge();

	// Threshold compaction failed -> ✗ Error.
	beginRun();
	title.onAssistantMessageEnd("stop");
	title.onCompactionStart();
	tick(100);
	title.onCompactionEnd({ reason: "threshold", aborted: false, error: true });
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✗ Error · project");
	title.acknowledge();

	// Failed compaction followed by successful retry -> ✓ Done.
	beginRun();
	title.onAssistantMessageEnd("stop");
	title.onCompactionStart();
	tick(100);
	title.onCompactionEnd({ reason: "threshold", aborted: false, error: true });
	title.onAssistantMessageEnd("stop");
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✓ Done · project");
	title.acknowledge();

	// Successful compaction after length without retry keeps ✗ Truncated.
	beginRun();
	title.onAssistantMessageEnd("length");
	title.onCompactionStart();
	tick(100);
	title.onCompactionEnd({ reason: "threshold", aborted: false });
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✗ Truncated · project");
	title.acknowledge();
});

test("idle pre-prompt auto-compaction never emits resting outcomes or lingers Compacting", (t) => {
	const { title, beginRun, writes, tick } = fixture(t);
	for (const reason of ["threshold", "overflow"] as const) {
		for (const end of [
			{ aborted: false },
			{ aborted: false, error: true },
			{ aborted: true },
		]) {
			title.onCompactionStart();
			tick(100);
			assert.equal(writes.at(-1), "↻ Compacting · project");
			title.onCompactionEnd({ reason, ...end });
			assert.equal(writes.at(-1), "π - project");
		}
	}
	beginRun();
	title.onAssistantMessageEnd("stop");
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✓ Done · project");
});

function createSlateHarness(options: { settings?: Record<string, unknown>; sessionId?: string } = {}) {
	const timings: unknown[] = [];
	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand() {},
		appendEntry(type: string, data: unknown) {
			if (type === "pi-slate-ui:thinking-duration") timings.push(data);
		},
		getSettings: () => options.settings ?? {},
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI;
	slateUI(pi);

	const writes: string[] = [];
	const inputListeners = new Set<(data: string) => unknown>();
	const originalSetTitle = (text: string) => { writes.push(text); };
	const terminal = { setTitle: originalSetTitle };
	const tui = { terminal, mode: "fullscreen", requestRender() {}, invalidate() {} } as unknown as TUI;
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s,
			selectedText: (s: string) => s,
			description: (s: string) => s,
			scrollInfo: (s: string) => s,
			noMatch: (s: string) => s,
		},
	} as unknown as EditorTheme;
	const keys = { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager;
	const theme = {
		name: "slate-dark",
		appearance: "dark",
		colors: {},
		getColorMode: () => "truecolor",
		fg: (_c: string, s: string) => s,
		bg: (_c: string, s: string) => s,
		bold: (s: string) => s,
		style: (s: string) => s,
	};
	let sessionId = options.sessionId ?? "sess-1";
	let lastHeader: { isWelcome?: boolean; render?: (w: number) => string[] } | undefined;
	let lastFooter: { render?: (w: number) => string[] } | undefined;
	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		model: undefined,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionName: () => "EarlySession",
			getCwd: () => "/tmp/project",
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
			getLeafId: () => null,
			buildContextEntries: () => [],
		},
		getContextUsage: () => undefined,
		ui: {
			theme,
			getTheme: () => theme,
			setTheme: () => ({ success: true }),
			setWorkingIndicator() {},
			setWorkingMessage() {},
			setHiddenThinkingLabel() {},
			addAutocompleteProvider() {},
			onTerminalInput(listener: (data: string) => unknown) {
				inputListeners.add(listener);
				return () => { inputListeners.delete(listener); };
			},
			setHeader(factory: (instance: TUI, th: unknown) => { isWelcome?: boolean; render?: (w: number) => string[] }) {
				lastHeader = factory(tui, theme);
			},
			setFooter(factory: (instance: TUI, th: unknown, data: unknown) => { render?: (w: number) => string[] }) {
				lastFooter = factory(tui, theme, {
					getGitBranch: () => "",
					onBranchChange: () => () => {},
					getExtensionStatuses: () => new Map(),
					getAvailableProviderCount: () => 1,
				});
			},
			setTitle: (text: string) => terminal.setTitle(text),
			setEditorComponent(factory: (instance: TUI, edTheme: EditorTheme, kb: KeybindingsManager) => unknown) {
				factory(tui, editorTheme, keys);
			},
		},
	} as unknown as ExtensionContext;

	const emit = async (event: string, payload: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(event) ?? []) {
			await handler({ type: event, ...payload }, ctx);
		}
	};

	const sendInput = (data: string) => {
		for (const listener of [...inputListeners]) listener(data);
	};

	return {
		writes,
		timings,
		terminal,
		originalSetTitle,
		emit,
		sendInput,
		setSessionId: (next: string) => { sessionId = next; },
		get header() { return lastHeader; },
		get footer() { return lastFooter; },
		get inputListenerCount() { return inputListeners.size; },
	};
}

test("startup thinking retains each block's full duration across or entirely before UI mount", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	for (const mountDuringTurn of [true, false]) {
		const h = createSlateHarness({ settings: { terminalTitle: mountDuringTurn } });
		t.after(() => h.emit("session_shutdown"));
		const message = { role: "assistant", stopReason: "stop" };
		const update = (type: string, contentIndex: number) =>
			h.emit("message_update", { message, assistantMessageEvent: { type, contentIndex } });
		now = 0;
		await h.emit("agent_start");
		await h.emit("message_start", { message });
		await update("thinking_start", 0);
		now = 380;
		await update("thinking_end", 0);
		now = 490;
		await update("thinking_delta", 2);
		now = 700;
		if (mountDuringTurn) await h.emit("session_start", { reason: "startup" });
		now = 790;
		await update("thinking_delta", 2);
		now = 1000;
		await h.emit("message_end", { message });
		await h.emit("turn_end", { message, messageEntryId: "early" });
		await h.emit("agent_settled", { aborted: false });
		if (!mountDuringTurn) await h.emit("session_start", { reason: "startup" });
		assert.deepEqual(h.timings, [{ id: "early", ms: { 0: 380, 2: 510 } }]);
	}
});

test("early confirm dialog before session_start does not suppress welcome menu", async () => {
	for (const settings of [{}, { terminalTitle: false }]) {
		const h = createSlateHarness({ settings });
		await h.emit("ui_prompt_start", { reason: "ui_prompt", kind: "confirm", title: "Check settings?" });
		await h.emit("ui_prompt_end", { reason: "ui_prompt", kind: "confirm", title: "Check settings?" });
		await h.emit("session_start", { reason: "startup" });
		assert.equal(h.header?.isWelcome, true);

		h.setSessionId("sess-new");
		await h.emit("ui_prompt_start", { reason: "ui_prompt", kind: "confirm", title: "Check settings?" });
		await h.emit("ui_prompt_end", { reason: "ui_prompt", kind: "confirm", title: "Check settings?" });
		await h.emit("session_start", { reason: "new" });
		assert.equal(h.header?.isWelcome, true);
		await h.emit("session_shutdown");
	}
});

test("slateUI preserves resting error produced during reload before session_start and restores on input", async () => {
	const h = createSlateHarness({ sessionId: "sess-reload" });
	// Fresh reloaded instance sees an earlier extension run a turn to error before Slate's session_start(reload).
	await h.emit("agent_start");
	await h.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.writes.at(-1), "Error · EarlySession");

	await h.emit("session_start", { reason: "reload" });
	assert.equal(h.writes.at(-1), "Error · EarlySession");
	assert.notEqual(h.terminal.setTitle, h.originalSetTitle);
	assert.equal(h.inputListenerCount, 1);

	// Typing acknowledges the reload-time resting error and restores Pi's native title.
	h.sendInput("h");
	assert.equal(h.writes.at(-1), "π - EarlySession - project");
	assert.equal(h.terminal.setTitle, h.originalSetTitle);

	// An already-started session receiving a normal reload clears prior resting state.
	await h.emit("agent_start");
	await h.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
	await h.emit("agent_settled", { aborted: false });
	assert.equal(h.writes.at(-1), "Error · EarlySession");
	const countBeforeReload = h.writes.length;
	await h.emit("session_start", { reason: "reload" });
	assert.equal(h.terminal.setTitle, h.originalSetTitle);
	assert.equal(h.writes.length, countBeforeReload);
	await h.emit("session_shutdown");
});

test("slateUI preserves resting error when earlier extension settles before session_start and clears on session switch", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand() {},
		appendEntry() {},
		getSettings: () => ({}),
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI;
	slateUI(pi);

	const writes: string[] = [];
	const originalSetTitle = (text: string) => { writes.push(text); };
	const terminal = { setTitle: originalSetTitle };
	const tui = { terminal, mode: "fullscreen", requestRender() {}, invalidate() {} } as unknown as TUI;
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s,
			selectedText: (s: string) => s,
			description: (s: string) => s,
			scrollInfo: (s: string) => s,
			noMatch: (s: string) => s,
		},
	} as unknown as EditorTheme;
	const keys = { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager;
	const theme = {
		name: "slate-dark",
		appearance: "dark",
		colors: {},
		getColorMode: () => "truecolor",
		fg: (_c: string, s: string) => s,
		bg: (_c: string, s: string) => s,
		bold: (s: string) => s,
		style: (s: string) => s,
	};
	let sessionId = "sess-1";
	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		model: undefined,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionName: () => "EarlySession",
			getCwd: () => "/tmp/project",
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
			getLeafId: () => null,
			buildContextEntries: () => [],
		},
		getContextUsage: () => undefined,
		ui: {
			theme,
			getTheme: () => theme,
			setTheme: () => ({ success: true }),
			setWorkingIndicator() {},
			setWorkingMessage() {},
			setHiddenThinkingLabel() {},
			addAutocompleteProvider() {},
			onTerminalInput: () => () => {},
			setHeader() {},
			setFooter() {},
			setTitle: (text: string) => terminal.setTitle(text),
			setEditorComponent(factory: (instance: TUI, edTheme: EditorTheme, kb: KeybindingsManager) => unknown) {
				factory(tui, editorTheme, keys);
			},
		},
	} as unknown as ExtensionContext;

	const emit = async (event: string, payload: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(event) ?? []) {
			await handler({ type: event, ...payload }, ctx);
		}
	};

	// Earlier extension runs a turn to settlement (error) before Slate's session_start runs.
	await emit("agent_start");
	await emit("message_end", { message: { role: "assistant", stopReason: "error" } });
	await emit("agent_settled", { aborted: false });
	assert.equal(writes.at(-1), "Error · EarlySession");

	// Slate's session_start for the same session preserves the resting error and guards post-bind writes.
	await emit("session_start", { reason: "startup" });
	terminal.setTitle("π - EarlySession - project");
	assert.equal(writes.at(-1), "Error · EarlySession");
	assert.notEqual(terminal.setTitle, originalSetTitle);

	// Switching via /new (even if the mock sessionId stayed the same) clears the old resting error and releases guard.
	const countBeforeNew = writes.length;
	await emit("session_start", { reason: "new" });
	assert.equal(terminal.setTitle, originalSetTitle);
	assert.equal(writes.length, countBeforeNew);

	// Switching to a brand new sessionId via session_start clears stale state; subsequent settled error is preserved if it ran before session_start.
	sessionId = "sess-2";
	await emit("agent_start");
	await emit("message_end", { message: { role: "assistant", stopReason: "error" } });
	await emit("agent_settled", { aborted: false });
	await emit("session_start", { reason: "resume" });
	assert.equal(writes.at(-1), "Error · EarlySession");
	assert.notEqual(terminal.setTitle, originalSetTitle);
	await emit("session_start", { reason: "new" });
	assert.equal(terminal.setTitle, originalSetTitle);
	await emit("session_shutdown");
});

test("idle manual compaction displays Compacting and persists outcome per config", (t) => {
	const { title, writes, tick } = fixture(t);
	title.onCompactionStart();
	tick(100);
	assert.deepEqual(writes, ["↻ Compacting · project"]);
	title.onCompactionEnd({ reason: "manual", aborted: false });
	assert.deepEqual(writes, ["↻ Compacting · project", "✓ Done · project"]);
	title.acknowledge();
	assert.equal(writes.at(-1), "π - project");

	title.onCompactionStart();
	tick(100);
	title.onCompactionEnd({ reason: "manual", aborted: false, error: true });
	assert.equal(writes.at(-1), "✗ Error · project");
	title.acknowledge();
	assert.equal(writes.at(-1), "π - project");

	title.onCompactionStart();
	tick(100);
	title.onCompactionEnd({ reason: "manual", aborted: true });
	assert.equal(writes.at(-1), "⊘ Interrupted · project");
	title.acknowledge();
	assert.equal(writes.at(-1), "π - project");
});

test("persistOutcome all retains Done, Error, and Interrupted and resolves retried errors to Done", (t) => {
	const all = fixture(t, { config: { persistOutcome: "all" } });
	all.beginRun();
	all.title.onAssistantMessageEnd("stop");
	all.title.onAgentSettled(false);
	assert.equal(all.writes.at(-1), "✓ Done · project");
	all.title.acknowledge();
	assert.equal(all.writes.at(-1), "π - project");

	// Retried error ending with stop settles as Done, not Error.
	all.beginRun();
	all.title.onAssistantMessageEnd("error");
	all.title.onAssistantMessageEnd("stop");
	all.title.onAgentSettled(false);
	assert.equal(all.writes.at(-1), "✓ Done · project");
	all.title.acknowledge();

	// Error persists until acknowledged.
	all.beginRun();
	all.title.onAssistantMessageEnd("error");
	all.title.onAgentSettled(false);
	assert.equal(all.writes.at(-1), "✗ Error · project");
	all.title.acknowledge();
	assert.equal(all.writes.at(-1), "π - project");
});

test("persistOutcome attention restores immediately on Done and persists Error and Interrupted", (t) => {
	const attention = fixture(t, { config: { persistOutcome: "attention" } });
	attention.beginRun();
	attention.start("a", "bash", "Build");
	attention.title.onAgentSettled(false);
	assert.equal(attention.writes.at(-1), "π - project");
	attention.beginRun();
	attention.title.onAgentSettled(true);
	assert.equal(attention.writes.at(-1), "⊘ Interrupted · project");
	attention.title.acknowledge();
	assert.equal(attention.writes.at(-1), "π - project");
});

test("persistOutcome none restores immediately on all outcomes", (t) => {
	const none = fixture(t, { config: { persistOutcome: "none" } });
	none.beginRun();
	none.start("a", "bash", "Build");
	none.title.onAssistantMessageEnd("error");
	none.title.onAgentSettled(false);
	assert.equal(none.writes.at(-1), "π - project");
});

test("latched task stays visible across tool gaps, unannotated tools, and thinking switches", (t) => {
	const { title, beginRun, start, end, setThinking, writes, tick } = fixture(t);
	beginRun();
	start("a", "edit", "Build");
	assert.deepEqual(writes, ["● Build · project"]);
	end("a", "edit");
	tick(40);
	start("long", "bash");
	start("b", "read");
	tick(5000);
	assert.deepEqual(writes, ["● Build · project"]);
	setThinking(true);
	tick(400);
	assert.deepEqual(writes, ["● Build · project", "◇ Build · project"]);
	end("long", "bash");
	end("b", "read");
	tick(5000);
	assert.deepEqual(writes, ["● Build · project", "◇ Build · project"]);
	title.restore();
	tick(500);
	assert.deepEqual(writes, ["● Build · project", "◇ Build · project", "π - project"]);
});

test("glyph flips do not reset labelSince so a new task updates on the original 3s dwell", (t) => {
	const { beginRun, start, end, setThinking, writes, tick } = fixture(t);
	beginRun();
	start("a", "bash", "First task");
	assert.deepEqual(writes, ["● First task · project"]);
	end("a", "bash");
	tick(2000);
	setThinking(true);
	tick(400); // glyph flips at t=2400; labelSince must remain t=0
	assert.deepEqual(writes, ["● First task · project", "◇ First task · project"]);
	start("b", "bash", "Second task");
	tick(599); // t=2999
	assert.deepEqual(writes, ["● First task · project", "◇ First task · project"]);
	tick(1); // t=3000 -> switches immediately without waiting another 3s
	assert.deepEqual(writes, ["● First task · project", "◇ First task · project", "◇ Second task · project"]);
});

test("explicit Working summary stays latched and matching fallback updates never rewrite", (t) => {
	const { title, beginRun, start, end, writes, tick } = fixture(t);
	beginRun();
	start("a", "edit", "Working");
	end("a", "edit");
	tick(500);
	assert.deepEqual(writes, ["● Working · project"]);
	title.updateActivity({ phase: "Working", summary: undefined });
	assert.deepEqual(writes, ["● Working · project"]);
});

test("group fallback persists across gaps, yields to active parallel phase, and clears on settle", (t) => {
	const { title, beginRun, start, end, setThinking, writes, tick } = fixture(t);
	assert.equal(toolGroupLabel("read"), "Exploring code");
	assert.equal(toolGroupLabel("grep"), "Exploring code");
	assert.equal(toolGroupLabel("edit"), "Editing files");
	assert.equal(toolGroupLabel("write"), "Editing files");
	assert.equal(toolGroupLabel("bash"), "Running shell");
	assert.equal(toolGroupLabel("codemode"), "Running Code Mode");
	assert.equal(toolGroupLabel("custom_plugin"), undefined);

	beginRun();
	start("r1", "read");
	tick(100);
	assert.equal(writes.at(-1), "● Reading · project");
	end("r1", "read");
	tick(250);
	assert.equal(writes.at(-1), "● Exploring code · project");
	setThinking(true);
	tick(400);
	assert.equal(writes.at(-1), "◇ Exploring code · project");
	// Active parallel phase wins over coarse group while tools run.
	setThinking(false);
	start("e1", "edit");
	start("e2", "write");
	tick(400);
	assert.equal(writes.at(-1), "● Running 2 tools · project");
	end("e1", "edit");
	end("e2", "write");
	tick(250);
	assert.equal(writes.at(-1), "● Editing files · project");
	// A concrete summary replaces group immediately (0ms) and is never overwritten by a later group.
	start("b1", "bash", "Run checks");
	assert.equal(writes.at(-1), "● Run checks · project");
	end("b1", "bash");
	start("r2", "read");
	tick(3500);
	assert.equal(writes.at(-1), "● Run checks · project");
	end("r2", "read");
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✓ Done · project");
	title.acknowledge();
	assert.equal(writes.at(-1), "π - project");
});

test("extractThinkingHeading selects latest standalone safe heading and rejects inline/private content", () => {
	assert.equal(extractThinkingHeading("**Inspect"), "");
	assert.equal(extractThinkingHeading("Plain prose without bold heading"), "");
	// During streaming (complete=false), an unterminated trailing line cannot be confirmed standalone.
	assert.equal(extractThinkingHeading("**Bold heading**", false), "");
	assert.equal(extractThinkingHeading("**Bold heading**\n", false), "Bold heading");
	assert.equal(extractThinkingHeading("**Bold heading**", true), "Bold heading");
	assert.equal(extractThinkingHeading("**Bold heading** followed by prose\n", true), "");
	assert.equal(extractThinkingHeading("**First heading**\nDetails\n**Second heading**"), "Second heading");
	assert.equal(extractThinkingHeading("**Locating title state**\n**Checking src/terminal-title.ts**"), "Locating title state");
	// Version numbers like v1.8.0 remain allowed while filenames are blocked.
	assert.equal(extractThinkingHeading("**Checking v1.8.0 behavior**\n", false), "Checking v1.8.0 behavior");
	assert.equal(extractThinkingHeading("**Checking v1.8.0.**\n", false), "Checking v1.8.0.");
	assert.equal(extractThinkingHeading("**检查v1.8.0版本**\n", false), "检查v1.8.0版本");
	assert.equal(extractThinkingHeading("**Thinking...**\n", false), "Thinking...");
	assert.equal(extractThinkingHeading("**...loading state**\n", false), "...loading state");
	assert.equal(extractThinkingHeading("**Tuning 2.5s dwell and 400ms glyph**\n", false), "Tuning 2.5s dwell and 400ms glyph");
	// Long safe heading (>80 cells) passes full privacy check and is cleanly truncated to <= 80 cells.
	const longSafe = "Reviewing layout alignment and checking typography spacing across multiple breakpoints and modes";
	const longSafeResult = extractThinkingHeading(`**${longSafe}**\n`, false);
	assert.ok(longSafeResult.length > 0 && visibleWidth(longSafeResult) <= 80, longSafeResult);
	for (const unsafe of [
		"The password is **EXAMPLE_VALUE** for this account.",
		"**User** said **secret**",
		"**Reading .env.local**",
		"**Reviewing .env.production**",
		"**Checking .env.local.bak**",
		"**Reviewing ..env**",
		"**Inspecting .eslintrc.cjs**",
		"**Checking config.json.**",
		"**Reviewing payroll.csv。**",
		"**Reading config.json，继续检查**",
		"**Checking config.json：下一步**",
		"**Inspecting config.json、secrets.yaml**",
		"**Checking (config.json)！**",
		"**检查.env.local.**",
		"**编辑.env.production文件**",
		"**查看payroll.csv数据**",
		"**Inspecting src\\private\\secrets**",
		"**检查 \\\\内部服务器\\人事\\工资**",
		"**Inspecting [config.json]**",
		"**Inspecting {config.json}**",
		"**Inspecting <config.json>**",
		"**检查「config.json」配置**",
		"**检查[.gitignore]规则**",
		"**读取config.json**",
		"**编辑.env文件**",
		"**检查 /客户/合同**",
		"**检查 src/内部合同**",
		"**Reviewing .gitignore**",
		"**Reading .gitconfig**",
		"**检查--verbose参数**",
		"**Reviewing customer data before sharing it with the team at private-contact@example.org**",
		"**检查/etc/passwd**",
		"**Checking /tmp**",
		"**Check docs.pdf**",
		"**Inspect --verbose output**",
		"**Reading /etc/hosts**",
		"**Updating terminal-title.ts**",
		"**Checking api.test.ts**",
		"**Editing .env file**",
		"**Fetching https://example.com/secret**",
		"**Passing --token=abc**",
		"**API_KEY=secret**",
		"**Email user@example.org**",
		"**A**",
	]) {
		assert.equal(extractThinkingHeading(unsafe), "", unsafe);
		assert.equal(extractThinkingHeading(unsafe + "\n", false), "", unsafe);
	}
	// Verify long email heading never leaks even under action-only layout.
	const emailCandidate = extractThinkingHeading(
		"**Reviewing customer data before sharing it with the team at private-contact@example.org**\n",
		false,
	);
	assert.equal(emailCandidate, "");
});

test("extractStreamingToolSummary waits for complete summary line and never reads unclosed fields", () => {
	// Partial shell header without newline is ignored during delta streaming.
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: 检查终" }, false), "");
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: 检查终端标题\nnpm test" }, false), "检查终端标题");
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: 检查终端标题" }, true), "检查终端标题");
	// Un-terminated credential header waits until newline, then credential filter rejects it.
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: https://user:EXAMPLE" }, false), "");
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: https://user:EXAMPLE@example.invalid\necho 1" }, false), "");
	// Codemode respects optional leading @options directive.
	assert.equal(
		extractStreamingToolSummary("codemode", { code: "// @options: {}\n// Summary: 核对" }, false),
		"",
	);
	assert.equal(
		extractStreamingToolSummary("codemode", { code: "// @options: {}\n// Summary: 核对工具渲染\nreturn 1;" }, false),
		"核对工具渲染",
	);
	// Explicit description/summary always waits for toolcall_end, even when multiple keys exist
	// or when command already contains a newline-terminated header.
	assert.equal(extractStreamingToolSummary("bash", { description: "Run te" }, false), "");
	assert.equal(extractStreamingToolSummary("bash", { prompt: "text", description: "https://user:EXAMPLE" }, false), "");
	assert.equal(extractStreamingToolSummary("bash", { description: "Run tests", command: "npm" }, false), "");
	assert.equal(
		extractStreamingToolSummary("bash", { command: "# Summary: Safe\necho 1", description: "https://user:EXAMPLE" }, false),
		"",
	);
	assert.equal(extractStreamingToolSummary("bash", { description: "Run tests" }, true), "Run tests");
	assert.equal(extractStreamingToolSummary("bash", { summary: "Check build" }, true), "Check build");
	// Credential patterns are filtered.
	assert.equal(extractStreamingToolSummary("bash", { command: "# Summary: Send Bearer secret\necho ok" }, false), "");
	assert.equal(extractStreamingToolSummary("bash", null, false), "");
});

test("ToolCallArgumentsStream split credentials never leak into any terminal title write", async () => {
	const h = createSlateHarness({ settings: { terminalTitle: true } });
	await h.emit("session_start", { reason: "startup" });
	await h.emit("agent_start");
	const stream = new ToolCallArgumentsStream();
	const part1 = stream.append('{"prompt":"text","description":"https://user:EXAMPLE');
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: part1 }] },
		assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0 },
	});
	const part2 = stream.append('@example.invalid"}');
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: part2 }] },
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", name: "bash", arguments: part2 } },
	});
	for (const write of h.writes) {
		assert.ok(!write.includes("EXAMPLE"), write);
		assert.ok(!write.includes("user:"), write);
		assert.ok(!write.includes("https://"), write);
	}
	await h.emit("session_shutdown");
});

test("ThinkingHeadingScanner scans incrementally across chunk splits and avoids quadratic backtracking", () => {
	const scanner = new ThinkingHeadingScanner();
	const chunks = ["**Lo", "cating ", "title**", "\n"];
	let acc = "";
	const results: string[] = [];
	for (const chunk of chunks) {
		acc += chunk;
		results.push(scanner.push(0, acc, false));
	}
	assert.deepEqual(results, ["", "", "", "Locating title"]);

	// Inline bold split across chunks never matches even after newline.
	scanner.reset();
	assert.equal(scanner.push(0, "**Inline**", false), "");
	assert.equal(scanner.push(0, "**Inline** prose\n", false), "");

	// Final heading without trailing newline is picked up on thinking_end (complete=true).
	scanner.reset();
	assert.equal(scanner.push(0, "**Final step**", false), "");
	assert.equal(scanner.push(0, "**Final step**", true), "Final step");

	// Long newline-only input must stay linear and fast (no quadratic regex stall).
	const longInput = "\n".repeat(16000) + "**Heading";
	const t0 = performance.now();
	assert.equal(extractThinkingHeading(longInput, false), "");
	scanner.reset();
	assert.equal(scanner.push(0, longInput, false), "");
	const elapsed = performance.now() - t0;
	assert.ok(elapsed < 50, `Expected linear scan under 50ms, took ${elapsed.toFixed(1)}ms`);

	// Deterministic O(N) scan-count check on 4000 x 5-char deltas without newline.
	const singleLineScanner = new ThinkingHeadingScanner();
	let singleAcc = "";
	const originalIndexOf = String.prototype.indexOf;
	let scannedChars = 0;
	String.prototype.indexOf = function (search: string, from = 0) {
		if (search === "\n") scannedChars += Math.max(0, this.length - from);
		return originalIndexOf.call(this, search, from);
	};
	try {
		for (let i = 0; i < 4000; i++) {
			singleAcc += "abcde";
			assert.equal(singleLineScanner.push(0, singleAcc, false), "");
		}
		assert.equal(scannedChars, singleAcc.length, `expected linear ${singleAcc.length} chars scanned, got ${scannedChars}`);
		// A normal heading after an overlong line (>256 chars) is still recognized.
		singleAcc += "\n**Recovered after long line**\n";
		assert.equal(singleLineScanner.push(0, singleAcc, false), "Recovered after long line");
	} finally {
		String.prototype.indexOf = originalIndexOf;
	}
});

test("ThinkingHeadingScanner preserves real line boundaries across hide/unhide, CRLF, thinking_end, and block switches", () => {
	const sc = new ThinkingHeadingScanner();
	// Hidden mid-line text must discard the rest of that line after unhide until the next newline.
	const hiddenPrefix = "The password is ";
	sc.skip(0, hiddenPrefix, false);
	assert.equal(sc.push(0, hiddenPrefix + "**EXAMPLE_VALUE**\n", false), "");
	assert.equal(sc.push(0, hiddenPrefix + "**EXAMPLE_VALUE**\n**Next safe heading**\n", false), "Next safe heading");

	// Hidden mid-line text followed by thinking_end without newline must also discard.
	sc.reset();
	sc.skip(0, hiddenPrefix, false);
	assert.equal(sc.push(0, hiddenPrefix + "**EXAMPLE_VALUE**", true), "");

	// Hidden block ending cleanly at LF allows the very next complete heading line.
	sc.reset();
	const hiddenComplete = "**Hidden heading**\n";
	sc.skip(0, hiddenComplete, false);
	assert.equal(sc.push(0, hiddenComplete + "**Next safe heading**\n", false), "Next safe heading");

	// CRLF complete ending and split CR/LF across hide boundary.
	sc.reset();
	const hiddenCrlf = "**Hidden heading**\r\n";
	sc.skip(0, hiddenCrlf, false);
	assert.equal(sc.push(0, hiddenCrlf + "**Next safe heading**\r\n", false), "Next safe heading");

	sc.reset();
	const hiddenCr = "The password is \r";
	sc.skip(0, hiddenCr, false);
	assert.equal(sc.push(0, hiddenCr + "\n**After split CRLF**\r\n", false), "After split CRLF");

	// Switching to a new contentIndex resets skipUntilNewline cleanly.
	sc.reset();
	sc.skip(0, "The password is ", false);
	assert.equal(sc.push(1, "**Block one heading**\n", false), "Block one heading");
	sc.reset();
	sc.skip(0, "The password is ", false);
	assert.equal(sc.push(1, "**Block one final**", true), "Block one final");

	// Hidden long line without newline stays O(N) after unhide.
	sc.reset();
	const longHidden = "x".repeat(20000);
	sc.skip(0, longHidden, false);
	const origIndexOf = String.prototype.indexOf;
	let scanned = 0;
	String.prototype.indexOf = function (search: string, from = 0) {
		if (search === "\n") scanned += Math.max(0, this.length - from);
		return origIndexOf.call(this, search, from);
	};
	try {
		assert.equal(sc.push(0, longHidden + "**Inline tail**\n", false), "");
		assert.equal(scanned, "**Inline tail**\n".length);
	} finally {
		String.prototype.indexOf = origIndexOf;
	}
});

test("ThinkingHeadingScanner preserves per-contentIndex cursors and never rescans shrunk hidden blocks", () => {
	const sc = new ThinkingHeadingScanner();
	// Interleaved contentIndex blocks must retain independent cursors and skip state.
	sc.skip(0, "**EXAMPLE_VALUE**\n", false);
	sc.skip(1, "ordinary note\n", false);
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**\nordinary text\n", false), "");
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**\nordinary text\n**Safe block 0**\n", false), "Safe block 0");
	assert.equal(sc.push(1, "ordinary note\n**Safe block 1**\n", false), "Safe block 1");

	// Interleaved cross-hide half-line must still discard until newline on block 0.
	sc.reset();
	sc.skip(0, "The password is ", false);
	sc.skip(1, "**Other hidden**\n", false);
	assert.equal(sc.push(0, "The password is **EXAMPLE_VALUE**\n", false), "");
	assert.equal(sc.push(0, "The password is **EXAMPLE_VALUE**\n**Recovered 0**\n", false), "Recovered 0");

	// Interleaved scanning across two blocks stays strictly O(N).
	sc.reset();
	let acc0 = "";
	let acc1 = "";
	const origIndexOf = String.prototype.indexOf;
	let scannedChars = 0;
	String.prototype.indexOf = function (search: string, from = 0) {
		if (search === "\n") scannedChars += Math.max(0, this.length - from);
		return origIndexOf.call(this, search, from);
	};
	try {
		for (let i = 0; i < 2000; i++) {
			acc0 += "abcde";
			assert.equal(sc.push(0, acc0, false), "");
			acc1 += "fghij";
			assert.equal(sc.push(1, acc1, false), "");
		}
		assert.equal(scannedChars, acc0.length + acc1.length);
	} finally {
		String.prototype.indexOf = origIndexOf;
	}

	// Shrunk text on thinking_end (e.g., openai-responses-shared.js assigning summary) must not rescan hidden content.
	sc.reset();
	sc.skip(0, "**EXAMPLE_VALUE**\n\n", false);
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**", true), "");

	// Mid-stream shrink ending with newline rejects the shrunk prefix and still accepts genuinely new lines.
	sc.reset();
	sc.skip(0, "**EXAMPLE_VALUE**\n\n", false);
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**\n", false), "");
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**\n**Safe after shrink**\n", false), "Safe after shrink");

	// Mid-stream shrink NOT ending with newline discards the crossed line tail until next newline.
	sc.reset();
	sc.skip(0, "**EXAMPLE_VALUE**\n\n", false);
	assert.equal(sc.push(0, "**EXAMPLE_VALUE**", false), "");
	assert.equal(sc.push(0, "**EXAMPLE_VALUE****INLINE**\n", false), "");
	assert.equal(sc.push(0, "**EXAMPLE_VALUE****INLINE**\n**Safe after partial shrink**\n", false), "Safe after partial shrink");

	// Control: never-hidden block keeps normal behavior when shrunk on thinking_end.
	sc.reset();
	assert.equal(sc.push(0, "**Normal heading**\n\n", false), "Normal heading");
	assert.equal(sc.push(0, "**Normal heading**", true), "Normal heading");

	// After reset(), the same contentIndex is cleanly reusable for a new message.
	sc.reset();
	sc.skip(0, "**EXAMPLE_VALUE**\n\n", false);
	sc.reset();
	assert.equal(sc.push(0, "**Fresh message heading**\n", false), "Fresh message heading");
});

test("slateUI never leaks interleaved or shrunk hidden thinking blocks and recovers cleanly", async () => {
	const settings: Record<string, unknown> = { terminalTitle: true, hideThinkingBlock: false };
	const h = createSlateHarness({ settings });
	await h.emit("session_start", { reason: "startup" });
	await h.emit("agent_start");
	await h.emit("message_start", { message: { role: "assistant" } });

	// Hide thinking while block 0 and block 1 receive interleaved content.
	settings.hideThinkingBlock = true;
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**EXAMPLE_VALUE**\n\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	await h.emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "**EXAMPLE_VALUE**\n\n" },
				{ type: "thinking", thinking: "ordinary note\n" },
			],
		},
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 1 },
	});

	// Unhide and deliver continuation on block 0 + shrunk thinking_end on block 0.
	settings.hideThinkingBlock = false;
	h.footer?.render?.(120);
	await h.emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "**EXAMPLE_VALUE**\n\nordinary text\n" },
				{ type: "thinking", thinking: "ordinary note\n" },
			],
		},
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	await h.emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "**EXAMPLE_VALUE**" },
				{ type: "thinking", thinking: "ordinary note\n" },
			],
		},
		assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
	});
	for (const w of h.writes) assert.ok(!w.includes("EXAMPLE_VALUE"), w);

	// New safe heading on block 1 displays cleanly.
	await h.emit("message_update", {
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "**EXAMPLE_VALUE**" },
				{ type: "thinking", thinking: "ordinary note\n**Recovered block 1**\n" },
			],
		},
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 1 },
	});
	assert.equal(h.writes.at(-1), "Recovered block 1 · EarlySession");

	// Next turn resets scanner and reuses contentIndex 0 cleanly.
	await h.emit("agent_settled", { aborted: false });
	await h.emit("agent_start");
	await h.emit("message_start", { message: { role: "assistant" } });
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Fresh message**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(h.writes.at(-1), "Fresh message · EarlySession");
	await h.emit("session_shutdown");
});

test("glyph timer flips independently from pending 3s task dwell and never overwrites urgent states", (t) => {
	const { title, beginRun, start, end, setThinking, writes, tick } = fixture(t);
	beginRun();
	setThinking(true);
	tick(100);
	// t = 100: show ◇ Check layout (labelSince=100, since=100).
	start("a", "bash", "Check layout");
	assert.equal(writes.at(-1), "◇ Check layout · project");

	// At +200ms (t=300): thinking ends AND new summary arrives -> glyph must flip at +400ms (t=500),
	// NOT stay stuck on ◇ until t=3100.
	tick(200);
	setThinking(false);
	end("a", "bash");
	start("b", "bash", "Run tests");
	tick(199);
	assert.equal(writes.at(-1), "◇ Check layout · project");
	tick(1);
	assert.equal(writes.at(-1), "● Check layout · project");

	// Settling at +2200ms (t=2300) emits Done immediately; stale 3s task timer must NOT overwrite Done.
	tick(1800);
	end("b", "bash");
	title.onAssistantMessageEnd("stop");
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✓ Done · project");
	tick(3000);
	assert.equal(writes.at(-1), "✓ Done · project");

	// Staying running past 3s updates the text cleanly after the independent glyph flip.
	beginRun();
	setThinking(true);
	start("c", "bash", "Check layout");
	assert.equal(writes.at(-1), "◇ Check layout · project");
	tick(200);
	setThinking(false);
	end("c", "bash");
	start("d", "bash", "Run tests");
	tick(200); // t=400
	assert.equal(writes.at(-1), "● Check layout · project");
	tick(2599); // t=2999
	assert.equal(writes.at(-1), "● Check layout · project");
	tick(1); // t=3000
	assert.equal(writes.at(-1), "● Run tests · project");

	// Confirm prompt during pending 3s task switch is never overwritten by the expired timer.
	tick(1000);
	setThinking(true);
	end("d", "bash");
	start("e", "bash", "Verify output");
	assert.equal(writes.at(-1), "◇ Run tests · project");
	tick(500);
	title.onPromptStart({ kind: "confirm", title: "Allow?" });
	assert.equal(writes.at(-1), "◆ Confirm · project");
	tick(5000);
	assert.equal(writes.at(-1), "◆ Confirm · project");
});

test("text expiring before glyph still respects 400ms glyph dwell and urgent interruption", (t) => {
	const { title, beginRun, start, end, setThinking, writes, tick } = fixture(t);
	beginRun();
	start("a", "bash", "Task A");
	assert.equal(writes.at(-1), "● Task A · project");

	// t=4000: glyph flips immediately to ◇ on Task A (glyphSince=4000, labelSince=0).
	tick(4000);
	setThinking(true);
	assert.equal(writes.at(-1), "◇ Task A · project");

	// t=4010: thinking ends AND Task B arrives -> textDue=4110 (coalesce 100ms), glyphDue=4400.
	tick(10);
	setThinking(false);
	end("a", "bash");
	start("b", "bash", "Task B");
	tick(99); // t=4109
	assert.equal(writes.at(-1), "◇ Task A · project");
	tick(1); // t=4110: text updates to Task B, glyph MUST remain ◇!
	assert.equal(writes.at(-1), "◇ Task B · project");
	tick(289); // t=4399
	assert.equal(writes.at(-1), "◇ Task B · project");
	tick(1); // t=4400: glyph flips to ●!
	assert.equal(writes.at(-1), "● Task B · project");

	// Urgent Done during pending glyph timer is never overwritten by the expired glyph timer.
	tick(4000);
	setThinking(true);
	assert.equal(writes.at(-1), "◇ Task B · project");
	tick(10);
	setThinking(false);
	end("b", "bash");
	start("c", "bash", "Task C");
	tick(100); // text updates to ◇ Task C; glyphTimer still pending for +290ms
	assert.equal(writes.at(-1), "◇ Task C · project");
	tick(90);
	end("c", "bash");
	title.onAssistantMessageEnd("stop");
	title.onAgentSettled(false);
	assert.equal(writes.at(-1), "✓ Done · project");
	tick(1000);
	assert.equal(writes.at(-1), "✓ Done · project");
});

test("clearThinkingHeading removes displayed thinking title even while an explicit summary is queued", (t) => {
	const { title, setThinking, beginRun, writes, tick } = fixture(t);
	beginRun();
	setThinking(true);
	title.onThinkingHeading("Locating title state");
	assert.equal(writes.at(-1), "◇ Locating title state · project");

	// Summary arrives at t=200ms and is queued behind 3s task dwell (latchedTask.source === "summary",
	// while shown.source === "thinking").
	tick(200);
	title.onStreamingSummary("Run checks");
	assert.equal(writes.at(-1), "◇ Locating title state · project");

	// Dynamic hide fires at t=300ms: must immediately replace old thinking title with the safe summary
	// and never re-emit the old thinking title on any later glyph/text timer.
	tick(100);
	setThinking(false);
	title.clearThinkingHeading();
	assert.equal(writes.at(-1), "● Run checks · project");
	const count = writes.length;
	tick(5000);
	assert.equal(writes.length, count);
	assert.ok(!writes.slice(-1)[0].includes("Locating title state"));
});

test("slateUI hides thinking heading on live visibility toggle without any new delta and restores on show", async () => {
	const settings: Record<string, unknown> = { terminalTitle: true, hideThinkingBlock: false };
	const h = createSlateHarness({ settings });
	await h.emit("session_start", { reason: "startup" });
	await h.emit("agent_start");
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Locating title state**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(h.writes.at(-1), "Locating title state · EarlySession");

	// Toggle hideThinkingBlock WITHOUT any new message_update/delta; footer render picks it up immediately.
	settings.hideThinkingBlock = true;
	h.footer?.render?.(120);
	assert.equal(h.writes.at(-1), "Thinking · EarlySession");

	// Re-show thinking and verify a new standalone heading appears again cleanly.
	settings.hideThinkingBlock = false;
	h.footer?.render?.(120);
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Locating title state**\n**Second safe step**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(h.writes.at(-1), "Second safe step · EarlySession");
	await h.emit("session_shutdown");
});

test("slateUI preserves runtime hide state even when merged project settings stay hideThinkingBlock=false", async () => {
	// Simulate a trusted project .pi/settings.json holding hideThinkingBlock=false while the user
	// hides thinking live via Ctrl+T (Pi sets AssistantMessageComponent.hideThinkingBlock=true,
	// while pi.getSettings().hideThinkingBlock remains false).
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Container } = await import("@earendil-works/pi-tui");
	const timings: unknown[] = [];
	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	const settings: Record<string, unknown> = { terminalTitle: true, hideThinkingBlock: false };
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand() {},
		appendEntry(type: string, data: unknown) {
			if (type === "pi-slate-ui:thinking-duration") timings.push(data);
		},
		getSettings: () => settings,
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI;
	slateUI(pi);

	const writes: string[] = [];
	const terminal = { setTitle: (text: string) => { writes.push(text); } };
	const theme = {
		name: "slate-dark",
		appearance: "dark",
		colors: {},
		getColorMode: () => "truecolor",
		fg: (_c: string, s: string) => s,
		bg: (_c: string, s: string) => s,
		bold: (s: string) => s,
		style: (s: string) => s,
	};
	const root = new Container();
	const headerBox = new Container();
	const chatBox = new Container();
	root.addChild(headerBox);
	root.addChild(new Container());
	root.addChild(chatBox);
	const tui = { terminal, mode: "fullscreen", children: [root], requestRender() {}, invalidate() {} } as unknown as TUI;
	const editorTheme = {
		borderColor: (s: string) => s,
		selectList: {
			selectedPrefix: (s: string) => s, selectedText: (s: string) => s,
			description: (s: string) => s, scrollInfo: (s: string) => s, noMatch: (s: string) => s,
		},
	} as unknown as EditorTheme;
	const keys = { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager;
	let headerComp: { render?: (w: number) => string[] } | undefined;
	let footerComp: { render?: (w: number) => string[] } | undefined;
	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		model: undefined,
		sessionManager: {
			getSessionId: () => "sess-proj",
			getSessionName: () => "ProjSession",
			getCwd: () => "/tmp/project",
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
			getLeafId: () => null,
			buildContextEntries: () => [],
		},
		getContextUsage: () => undefined,
		ui: {
			theme,
			getTheme: () => theme,
			setTheme: () => ({ success: true }),
			setWorkingIndicator() {},
			setWorkingMessage() {},
			setHiddenThinkingLabel() {},
			addAutocompleteProvider() {},
			onTerminalInput: () => () => {},
			setHeader(factory: (instance: TUI, th: unknown) => { render?: (w: number) => string[] }) {
				headerComp = factory(tui, theme);
				headerBox.addChild(headerComp as never);
			},
			setFooter(factory: (instance: TUI, th: unknown, data: unknown) => { render?: (w: number) => string[] }) {
				footerComp = factory(tui, theme, {
					getGitBranch: () => "", onBranchChange: () => () => {},
					getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1,
				});
			},
			setTitle: (text: string) => terminal.setTitle(text),
			setEditorComponent(factory: (instance: TUI, edTheme: EditorTheme, kb: KeybindingsManager) => unknown) {
				factory(tui, editorTheme, keys);
			},
		},
	} as unknown as ExtensionContext;
	const emit = async (event: string, payload: Record<string, unknown> = {}) => {
		for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, ctx);
	};

	await emit("session_start", { reason: "startup" });
	await emit("agent_start");
	const assistantComp = new AssistantMessageComponent(undefined, false);
	chatBox.addChild(assistantComp);
	await emit("message_start", { message: { role: "assistant" } });
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Locating title state**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(writes.at(-1), "Locating title state · ProjSession");

	// Runtime Ctrl+T hides thinking while merged project setting stays false.
	assistantComp.setHideThinkingBlock(true);
	assert.equal(writes.at(-1), "Thinking · ProjSession");

	// Rerendering header/footer and streaming another heading into the SAME block must NOT leak it!
	headerComp?.render?.(100);
	footerComp?.render?.(100);
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Locating title state**\n**Reviewing cost plan**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	for (const w of writes) assert.ok(!w.includes("Reviewing cost plan"), w);
	assert.equal(writes.at(-1), "Thinking · ProjSession");

	// /new preserves runtime hide state when persisted settings did not change.
	await emit("agent_settled", { aborted: false });
	await emit("session_start", { reason: "new" });
	await emit("agent_start");
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Still hidden step**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	for (const w of writes) assert.ok(!w.includes("Still hidden step"), w);

	// Active unhide via runtime toggle shows headings again, while cross-hide inline bold never leaks.
	const assistantComp2 = new AssistantMessageComponent(undefined, true);
	chatBox.children.length = 0;
	chatBox.addChild(assistantComp2);
	await emit("message_start", { message: { role: "assistant" } });
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "The password is " }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assistantComp2.setHideThinkingBlock(false);
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "The password is **EXAMPLE_VALUE**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	for (const w of writes) assert.ok(!w.includes("EXAMPLE_VALUE"), w);
	await emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "The password is **EXAMPLE_VALUE**\n**Final visible step**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(writes.at(-1), "Final visible step · ProjSession");
	await emit("session_shutdown");
});

test("cold-start thinking heading fills before summary and never overwrites explicit summary", (t) => {
	const { title, beginRun, start, end, setThinking, writes, tick } = fixture(t);
	beginRun();
	setThinking(true);
	tick(100);
	assert.equal(writes.at(-1), "◇ Thinking · project");
	title.onThinkingHeading("Locating title state");
	assert.equal(writes.at(-1), "◇ Locating title state · project");
	tick(3000);
	title.onThinkingHeading("Updating dwell logic");
	tick(100);
	assert.equal(writes.at(-1), "◇ Updating dwell logic · project");
	// Streaming explicit summary replaces the cold-start thinking heading after dwell.
	title.onStreamingSummary("检查终端标题状态机");
	tick(2999);
	assert.equal(writes.at(-1), "◇ Updating dwell logic · project");
	tick(1);
	assert.equal(writes.at(-1), "◇ 检查终端标题状态机 · project");
	// Later thinking headings never overwrite an explicit summary in the same run.
	start("b1", "bash", "检查终端标题状态机");
	end("b1", "bash");
	tick(5000);
	title.onThinkingHeading("Finalizing response");
	tick(5000);
	assert.equal(writes.at(-1), "◇ 检查终端标题状态机 · project");
});

test("slateUI wires message_update streaming headings, respects hideThinkingBlock, and skips after summary", async () => {
	const settings: Record<string, unknown> = { terminalTitle: true, hideThinkingBlock: false };
	const h = createSlateHarness({ settings });
	await h.emit("session_start", { reason: "startup" });
	await h.emit("agent_start");
	// Mock message without content array does not throw.
	await h.emit("message_update", {
		message: { role: "assistant", stopReason: "stop" },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	// Standalone bold heading line terminated by newline shows up.
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Analyzing layout**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(h.writes.at(-1), "Analyzing layout · EarlySession");
	// Toggling hideThinkingBlock on mid-turn clears any active thinking heading back to generic Thinking.
	settings.hideThinkingBlock = true;
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Analyzing layout**\n**Secret step**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.ok(!h.writes.at(-1)?.includes("Secret step"), h.writes.at(-1));
	assert.ok(!h.writes.at(-1)?.includes("Analyzing layout"), h.writes.at(-1));

	// Once an explicit summary is latched, subsequent thinking_delta never reads thinking text.
	settings.hideThinkingBlock = false;
	await h.emit("message_update", {
		message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "# Summary: 运行检查\nnpm run check" } }] },
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", name: "bash", arguments: { command: "# Summary: 运行检查\nnpm run check" } } },
	});
	let thinkingReads = 0;
	const spyPart = {
		type: "thinking",
		get thinking() {
			thinkingReads++;
			return "**Should not be scanned**\n";
		},
	};
	await h.emit("message_update", {
		message: { role: "assistant", content: [spyPart] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.equal(thinkingReads, 0);
	await h.emit("session_shutdown");

	// hideThinkingBlock=true from startup never exposes thinking headings at all.
	const hidden = createSlateHarness({ settings: { terminalTitle: true, hideThinkingBlock: true } });
	await hidden.emit("session_start", { reason: "startup" });
	await hidden.emit("agent_start");
	await hidden.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Private thought**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	await hidden.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Private thought**\n" }] },
		assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
	});
	for (const write of hidden.writes) assert.ok(!write.includes("Private thought"), write);
	await hidden.emit("session_shutdown");

	// Disabled mode emits nothing on streaming updates.
	const disabled = createSlateHarness({ settings: { terminalTitle: false } });
	await disabled.emit("session_start", { reason: "startup" });
	await disabled.emit("agent_start");
	await disabled.emit("message_update", {
		message: { role: "assistant", content: [{ type: "thinking", thinking: "**Analyzing layout**\n" }] },
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0 },
	});
	assert.deepEqual(disabled.writes, []);
	await disabled.emit("session_shutdown");
});

test("parallel siblings keep the oldest active summary and skip superseded updates", (t) => {
	const { title, beginRun, start, end, writes, tick } = fixture(t);
	beginRun();
	start("a", "read");
	start("b", "bash", "Build");
	start("c", "bash", "Test");
	end("a", "read");
	tick(250);
	assert.deepEqual(writes, ["● Build · project"]);
	end("b", "bash");
	tick(2750);
	assert.deepEqual(writes, ["● Build · project", "● Test · project"]);
	tick(99);
	start("d", "edit", "Stale");
	end("c", "bash");
	end("d", "edit");
	tick(3500);
	assert.deepEqual(writes, ["● Build · project", "● Test · project", "● Stale · project"]);
	title.restore();
	title.restore();
	tick(1000);
	assert.deepEqual(writes, ["● Build · project", "● Test · project", "● Stale · project", "π - project"]);
});

for (const [id, first, remaining] of [["", "Short", "Long"], ["shared", "Long", "Short"]]) {
	test(`parallel calls sharing ID "${id}" retain ${remaining} after ${first} finishes`, (t) => {
		const { beginRun, start, end, activity, writes, tick } = fixture(t);
		beginRun();
		start(id, "bash", "Long");
		start(id, "bash", "Short");
		assert.equal(activity.phase, "Running 2 tools");
		activity.result({ toolCallId: id, toolName: "bash", input: { summary: first }, content: [] });
		end(id, "bash");
		tick(3000);
		assert.equal(activity.phase, "Running shell");
		assert.equal(writes.at(-1), `● ${remaining} · project`);
		end(id, "bash");
		assert.equal(activity.phase, undefined);
	});
}

test("the last of three duplicate IDs can finish before an identical first summary", (t) => {
	const { beginRun, start, activity } = fixture(t);
	beginRun();
	const call = { toolCallId: "shared", toolName: "bash" };
	const inputs = [{ summary: "Check" }, { summary: "Build" }, { summary: "Check" }];
	for (const input of inputs) {
		start(call.toolCallId, call.toolName, input.summary);
		activity.prepare({ ...call, input });
	}
	const content: [] = [];
	activity.result({ ...call, input: inputs[2], content });
	activity.end({ ...call, result: { content } });
	assert.equal(activity.summary, "Check");
});

test("a delayed result hook may reverse the end order of calls sharing an ID", (t) => {
	const { beginRun, start, activity } = fixture(t);
	beginRun();
	const call = { toolCallId: "shared", toolName: "bash" };
	start(call.toolCallId, call.toolName, "Check");
	start(call.toolCallId, call.toolName, "Build");
	const content: [] = [];
	activity.result({ ...call, input: { summary: "Check" }, content: [] });
	activity.result({ ...call, input: { summary: "Build" }, content });
	activity.end({ ...call, result: { content } });
	assert.equal(activity.summary, "Check");
});

test("calls with a reused ID and a failed preflight do not erase an earlier call", (t) => {
	const { beginRun, start, end, activity } = fixture(t);
	beginRun();
	start("id", "bash", "Keep");
	start("id", "bash", "Blocked");
	end("id", "bash");
	assert.equal(activity.summary, "Keep");
	start("id", "read");
	end("id", "bash");
	assert.equal(activity.phase, "Reading");
});

test("disabled titles skip argument inspection and count only top-level tools", () => {
	const activity = new ToolActivity();
	const args = { get description(): string { throw new Error("unexpected summary lookup"); } };
	const call = { type: "tool_execution_start", toolCallId: "", toolName: "codemode", args } as const;
	activity.start(call, false);
	activity.start({ ...call, toolCallId: "/1", parentToolCallId: "" }, false);
	assert.equal(activity.phase, "Running Code Mode");
	assert.equal(activity.summary, undefined);
	activity.clear();
	assert.equal(activity.phase, undefined);
});

test("nested summaries respect the parent and cannot outlive it", (t) => {
	const { beginRun, start, end, writes, tick, activity } = fixture(t);
	beginRun();
	start("parent", "codemode", "Build");
	start("child", "bash", "Run checks", "parent");
	tick(200);
	assert.deepEqual(writes, ["● Build · project"]);
	end("parent", "codemode");
	start("late", "bash", "Stale", "child");
	assert.equal(activity.summary, undefined);
	tick(3500);
	// Build stays latched after parent ends; late grandchild is ignored.
	assert.deepEqual(writes, ["● Build · project"]);
});

test("a grandchild ending after its parent cannot mask the next nested summary", (t) => {
	const { beginRun, start, end, writes, tick, activity } = fixture(t);
	beginRun();
	start("root", "codemode");
	start("child", "plugin", undefined, "root");
	start("grandchild", "bash", "Old", "child");
	end("child", "plugin", "root");
	tick(250);
	end("grandchild", "bash", "child");
	start("next", "bash", "New", "root");
	tick(3000);
	assert.equal(activity.phase, "Running Code Mode");
	assert.deepEqual(writes, ["● Old · project", "● New · project"]);
});

test("a large burst of unlabelled children keeps the first readable summary until cleanup", (t) => {
	const { beginRun, start, end, writes, tick, activity } = fixture(t);
	beginRun();
	start("root", "codemode");
	for (let i = 0; i < 1600; i++) start(String(i), "read", undefined, "root");
	start("a", "bash", "First", "root");
	start("b", "bash", "Second", "root");
	tick(250);
	end("a", "bash", "root");
	tick(3000);
	assert.deepEqual(writes, ["● First · project", "● Second · project"]);
	end("root", "codemode");
	assert.equal(activity.summary, undefined);
	assert.equal(activity.end({ toolCallId: "100", toolName: "read", parentToolCallId: "root", result: {} }), false);
});

test("scoped guard silently suppresses redundant native writes, passes through 3rd-party titles, and releases on idle", (t) => {
	const { title, beginRun, start, writes, terminal, original } = fixture(t);
	title.attachTerminal(terminal);
	// Not installed while idle.
	assert.equal(terminal.setTitle, original);
	beginRun();
	start("a", "read", "Check");
	assert.notEqual(terminal.setTitle, original);
	assert.deepEqual(writes, ["● Check · project"]);
	// Pi's redundant native title write is silently dropped (0 extra writes).
	terminal.setTitle("π - project");
	assert.deepEqual(writes, ["● Check · project"]);
	// Third-party extension title passes through.
	terminal.setTitle("Another extension");
	assert.deepEqual(writes, ["● Check · project", "Another extension"]);
	// Subsequent Pi native write restores Slate's active title after external override.
	terminal.setTitle("π - project");
	assert.deepEqual(writes, ["● Check · project", "Another extension", "● Check · project"]);
	// Released on restore.
	title.restore();
	assert.equal(terminal.setTitle, original);
	assert.equal(writes.at(-1), "π - project");
});

test("custom Pi distributions guard, update anchor on rename, and restore their own native title", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "slate-app-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(readAppTitle(dir), "π");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ piConfig: { name: "custom-pi" } }));
	const prefix = readAppTitle(dir);
	assert.equal(prefix, "custom-pi");
	const { title, beginRun, start, terminal, writes, rename } = fixture(t, { prefix });
	title.attachTerminal(terminal);
	beginRun();
	start("a", "bash", "Build");
	terminal.setTitle("custom-pi - project");
	assert.deepEqual(writes, ["● Build · project"]);
	rename("Named");
	assert.deepEqual(writes, ["● Build · project", "● Build · Named"]);
	title.restore();
	assert.equal(writes.at(-1), "custom-pi - Named - project");
});

test("a rename in a gap updates the embedded anchor cleanly", (t) => {
	const { title, beginRun, start, end, writes, tick, rename, terminal } = fixture(t);
	title.attachTerminal(terminal);
	beginRun();
	start("a", "read", "Check");
	tick(250);
	end("a", "read");
	rename("Renamed");
	assert.deepEqual(writes, ["● Check · project", "● Check · Renamed"]);
	start("b", "read", "Check");
	tick(600);
	assert.deepEqual(writes, ["● Check · project", "● Check · Renamed"]);
	title.restore();
	assert.equal(writes.at(-1), "π - Renamed - project");
});

test("replacing a terminal, resetForSessionSwitch, or settling before the first write releases the guard", (t) => {
	const { title, beginRun, terminal, original, writes, tick } = fixture(t);
	const next = { setTitle: original };
	title.attachTerminal(terminal);
	beginRun();
	// Before first write, guard isn't even attached yet.
	assert.equal(terminal.setTitle, original);
	tick(100);
	assert.notEqual(terminal.setTitle, original);
	title.attachTerminal(next);
	assert.equal(terminal.setTitle, original);
	assert.notEqual(next.setTitle, original);
	// resetForSessionSwitch releases guard without emitting old nativeTitle().
	const countBeforeReset = writes.length;
	title.resetForSessionSwitch();
	assert.equal(next.setTitle, original);
	assert.equal(writes.length, countBeforeReset);
	tick(500);
	assert.equal(writes.length, countBeforeReset);
});

test("a delayed rename during a summary hold cannot prevent restoration", (t) => {
	const { title, beginRun, start, end, writes, tick, rename } = fixture(t);
	rename("New name", false);
	beginRun();
	start("a", "edit", "Build");
	end("a", "edit");
	tick(80);
	title.onSessionInfoChanged();
	assert.equal(writes.at(-1), "● Build · New name");
	title.restore();
	tick(600);
	assert.equal(writes.at(-1), "π - New name - project");
});

test("brief summaries stay latched across tool gaps, settlement cancels pending writes, and renames survive restoration", (t) => {
	const { title, beginRun, start, end, writes, tick, rename } = fixture(t);
	title.restore();
	tick(1000);
	assert.deepEqual(writes, []);
	beginRun();
	start("a", "bash", "Check");
	end("a", "bash");
	tick(5000);
	assert.deepEqual(writes, ["● Check · project"]);
	rename("Renamed");
	title.restore();
	assert.deepEqual(writes.slice(-2), ["● Check · Renamed", "π - Renamed - project"]);
});
