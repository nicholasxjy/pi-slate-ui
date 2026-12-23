import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type MarkdownTheme, Spacer, stripTerminalSequences, Text, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import { EMPTY_LINES, toolCompactPhase } from "../src/compact-groups.ts";
import { DEFAULT_COMPACT_CONFIG, parseCompactConfig, resolveCompactArg, type CompactConfig } from "../src/compact.ts";
import { collectUserPrompts } from "../src/sticky-prompt.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { context, testTheme } from "./fixtures.ts";

const text = (value: string) => ({ type: "text" as const, text: value });
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

const mdTheme: MarkdownTheme = {
	heading: (s) => s, link: (s) => s, linkUrl: (s) => s,
	code: (s) => s, codeBlock: (s) => s, codeBlockBorder: (s) => s,
	quote: (s) => s, quoteBorder: (s) => s, hr: () => "---", listBullet: (s) => s,
	bold: (s) => s, italic: (s) => s, strikethrough: (s) => s, underline: (s) => s,
};

function makeTui(chat: Container, mode: "fullscreen" | "regular" = "fullscreen") {
	const root = new Container();
	return {
		mode,
		terminal: { rows: 40, columns: 100, write() {} },
		children: [root, chat],
		requestRender() {},
		startAnimation() {},
		stopAnimation() {},
		getScreenLines: () => [],
	} as unknown as TUI;
}

function makeTranscript(tui: TUI, compact: () => CompactConfig, getToolsExpanded: () => boolean = () => false) {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	return new ThinkingTranscript(
		{
			getCommands: () => [],
			getSettings: () => ({ hideThinkingBlock: false, outputPad: 1 }),
			appendEntry() {},
		} as never,
		tui,
		theme,
		undefined,
		undefined,
		undefined,
		undefined,
		compact,
		undefined,
		getToolsExpanded,
	);
}

test("parseCompactConfig handles boolean, object, and invalid values", () => {
	assert.deepEqual(parseCompactConfig(undefined), DEFAULT_COMPACT_CONFIG);
	assert.deepEqual(parseCompactConfig(false), { enabled: false, streamingPreview: true });
	assert.deepEqual(parseCompactConfig(true), { enabled: true, streamingPreview: true });
	assert.deepEqual(parseCompactConfig({}), { enabled: true, streamingPreview: true });
	assert.deepEqual(parseCompactConfig({ enabled: false }), { enabled: false, streamingPreview: true });
	assert.deepEqual(parseCompactConfig({ enabled: true, streamingPreview: false }), { enabled: true, streamingPreview: false });
	assert.deepEqual(parseCompactConfig({ streamingPreview: false }), { enabled: true, streamingPreview: false });
	assert.deepEqual(parseCompactConfig("yes"), DEFAULT_COMPACT_CONFIG);
	assert.deepEqual(parseCompactConfig([]), DEFAULT_COMPACT_CONFIG);
	assert.deepEqual(parseCompactConfig(null), DEFAULT_COMPACT_CONFIG);
});

test("resolveCompactArg parses toggle, on, off, and rejects unknown values", () => {
	assert.equal(resolveCompactArg(""), "toggle");
	assert.equal(resolveCompactArg("  toggle "), "toggle");
	for (const word of ["on", "ON", "true", "1", "enable", "enabled"]) {
		assert.equal(resolveCompactArg(word), "on");
	}
	for (const word of ["off", "OFF", "false", "0", "disable", "disabled"]) {
		assert.equal(resolveCompactArg(word), "off");
	}
	assert.equal(resolveCompactArg("maybe"), undefined);
	assert.equal(resolveCompactArg("auto"), undefined);
});

test("compact bash streaming uses 2-line preview by default and 1-line when streamingPreview is false", () => {
	let cfg: CompactConfig = { enabled: true, streamingPreview: true };
	const renderer = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => cfg);
	assert.ok(renderer.renderCall && renderer.renderResult);
	const state = {};
	const args = { command: "# Summary: Run tests\necho one\necho two" };
	const callCtx = context({ isPartial: true, state, args });
	const callLines = plain(renderer.renderCall(args, testTheme, callCtx).render(80));
	assert.equal(callLines.length, 1);
	assert.match(callLines[0], /Running Run tests/);
	assert.ok(!callLines.some((l) => l.includes("$ echo")), "compact live call hides duplicate $ cmd");

	const resCtx = context({ isPartial: true, state, args });
	const resComp = renderer.renderResult(
		{ content: [text("suite 1: ok\nsuite 2: ok\nsuite 3: ok\nsuite 4: ok\n\n")], details: {} },
		{ expanded: false, isPartial: true },
		testTheme,
		resCtx,
	);
	const resLines = plain(resComp.render(80));
	assert.equal(resLines.length, 1);
	assert.match(resLines[0], /suite 4: ok/);

	// Disable streamingPreview -> strict 1-line (no result rows while streaming)
	cfg = { enabled: true, streamingPreview: false };
	const res1 = renderer.renderResult(
		{ content: [text("suite 1: ok\nsuite 4: ok\n")], details: {} },
		{ expanded: false, isPartial: true },
		testTheme,
		context({ isPartial: true, state, args, lastComponent: resComp }),
	);
	assert.equal(res1.render(80).length, 0);

	// Expanded still shows full output and command
	const expCall = plain(renderer.renderCall(args, testTheme, context({ isPartial: true, expanded: true, state, args })).render(80));
	assert.ok(expCall.some((l) => l.includes("echo one")));
	const expRes = plain(renderer.renderResult(
		{ content: [text("suite 1: ok\nsuite 2: ok\nsuite 3: ok\n")], details: {} },
		{ expanded: true, isPartial: true },
		testTheme,
		context({ isPartial: true, expanded: true, state, args }),
	).render(80));
	assert.ok(expRes.some((l) => l.includes("suite 1: ok")));
	assert.ok(expRes.some((l) => l.includes("suite 3: ok")));
});

test("compact live output hides OSC 8 targets crossing the tail boundary", () => {
	const { renderResult } = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => parseCompactConfig(true));
	assert.ok(renderResult);
	const options = { expanded: false, isPartial: true };
	const target = `https://example.org/${"x".repeat(600)}?private=${"y".repeat(450)}`;
	for (const end of ["\x07", "\x1b\\", "\x9c"]) {
		const link = `\x1b]8;;${target}${end}label\x1b]8;;${end}`;
		const result = renderResult({ content: [text(link)], details: {} }, options, testTheme, context(options));
		assert.deepEqual(plain(result.render(80)), ["  │ label"]);
	}
});

test("compact live output waits for an unfinished OSC target before showing the label", () => {
	const { renderResult } = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => parseCompactConfig(true));
	assert.ok(renderResult);
	const ctx = context({ isPartial: true });
	for (const opener of ["\x1b]", "\x9d"]) {
		const start = `previous\n${opener}8;;https://example.org/private`;
		const long = start + "x".repeat(800);
		for (const [raw, expected] of [[start, "previous"], [long, "previous"], [long + "\x07label\x1b]8;;\x07", "label"]]) {
			const result = renderResult({ content: [text(raw)], details: {} }, ctx, testTheme, ctx);
			assert.deepEqual(plain(result.render(80)), [`  │ ${expected}`]);
			ctx.lastComponent = result;
		}
	}
});

test("compact live output selects the last visible line after normalizing progress and ANSI", () => {
	const { renderResult } = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => parseCompactConfig(true));
	assert.ok(renderResult);
	const options = { expanded: false, isPartial: true };
	for (const [raw, expected] of [
		["start\r50%\r100%", "100%"],
		["ok\r\n\x1b[0m\n", "ok"],
		["\x1b[32mfinished\x1b[0m" + "\n".repeat(600), "finished"],
		["\x1b[0m\n  ", "earlier"],
	]) {
		const result = renderResult({ content: [text("earlier"), text(raw)], details: {} }, options, testTheme, context(options));
		assert.deepEqual(plain(result.render(80)), [`  │ ${expected}`]);
	}
});

test("compact live rows fit the viewport and defer metadata until completion or expansion", () => {
	const cfg = parseCompactConfig(true);
	const details = { fullOutputPath: "/tmp/fixture.log", truncation: { truncated: true }, imageUnsupportedByModel: "fixture" };
	const output = { content: [text("progress " + "测试👩‍💻".repeat(30)), { type: "image" as const, data: "", mimeType: "image/png" }], details };
	for (const fullscreen of [true, false]) {
		const { renderCall, renderResult } = resolveToolRenderer("bash", () => undefined, () => fullscreen, undefined, () => cfg);
		assert.ok(renderCall && renderResult);
		const ctx = context({ args: { command: "build" }, isPartial: true });
		const call = renderCall(ctx.args, testTheme, ctx);
		for (const enabled of [true, false, true]) {
			cfg.streamingPreview = enabled;
			const result = renderResult(output, ctx, testTheme, ctx);
			ctx.lastComponent = result;
			for (const width of [38, 80]) {
				const rows: string[] = [...call.render(width), ...result.render(width)];
				assert.equal(rows.length, enabled ? 2 : 1);
				assert.ok(rows.every(row => visibleWidth(row) <= width));
				if (enabled) assert.match(plain(rows)[1], /progress .*…$/);
			}
		}
		for (const options of [{ expanded: true, isPartial: true }, { expanded: false, isPartial: false }]) {
			const result = renderResult(output, options, testTheme, { ...ctx, ...options });
			const lines = plain(result.render(80)).join("\n");
			assert.match(lines, /Full output · \/tmp\/fixture.log/);
			assert.match(lines, /Output truncated by tool/);
			assert.match(lines, /1 image/);
			assert.match(lines, /fixture received an image placeholder/);
		}
	}
});

test("compact Agent uses a single status row while preserving native live components", () => {
	const cfg = parseCompactConfig(true);
	const output = { content: [text("raw update")], details: { status: "running", activity: "reviewing ".repeat(20) } };
	const options = { expanded: false, isPartial: true };
	const render = resolveToolRenderer("Agent", () => undefined, () => true, undefined, () => cfg).renderResult!;
	const rows = plain(render(output, options, testTheme, context(options)).render(38));
	assert.equal(rows.length, 1);
	assert.match(rows[0], /Running · reviewing/);
	cfg.streamingPreview = false;
	assert.deepEqual(render(output, options, testTheme, context(options)).render(38), []);
	const native = resolveToolRenderer("Agent", () => ({ renderResult: () => new Text("tree\ncontrols", 0, 0) }), () => true, undefined, () => cfg);
	const nativeRows = plain(native.renderResult!(output, options, testTheme, context(options)).render(38));
	assert.match(nativeRows.join("\n"), /tree\n.*controls/);
});

test("compact streaming codemode keeps at most last call when preview enabled and none when disabled", () => {
	let cfg: CompactConfig = { enabled: true, streamingPreview: true };
	const renderer = resolveToolRenderer("codemode", () => undefined, () => true, undefined, () => cfg);
	assert.ok(renderer.renderResult);
	const details = {
		calls: [
			{ name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 2 },
			{ name: "read", args: '{"path":"b.ts"}', status: "running" },
		],
	};
	const comp = renderer.renderResult({ content: [], details }, { expanded: false, isPartial: true }, testTheme, context({ isPartial: true }));
	const lines = plain(comp.render(80));
	assert.equal(lines.length, 1);
	assert.match(lines[0], /b\.ts/);

	cfg = { enabled: true, streamingPreview: false };
	const compOff = renderer.renderResult(
		{ content: [], details },
		{ expanded: false, isPartial: true },
		testTheme,
		context({ isPartial: true, lastComponent: comp }),
	);
	assert.equal(compOff.render(80).length, 0);
});

test("compact failed bash removes internal blank ┃ separators while preserving stderr, command, and exit code", () => {
	const cfg: CompactConfig = { enabled: true, streamingPreview: true };
	const renderer = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => cfg);
	assert.ok(renderer.renderCall && renderer.renderResult);
	const state = {};
	const args = { command: "# Summary: Check lint\necho oops >&2; exit 2" };
	const partialRes = renderer.renderResult(
		{ content: [text("working...")], details: {} },
		{ expanded: false, isPartial: true },
		testTheme,
		context({ isPartial: true, state, args }),
	);
	assert.equal(partialRes.render(80).length, 1);

	// Reuse the same ToolRows instance across isPartial -> isError transition
	const callLines = plain(renderer.renderCall(args, testTheme, context({ isPartial: false, isError: true, state, args })).render(80));
	const errRes = renderer.renderResult(
		{ content: [text("oops\n\nCommand exited with code 2")], details: {} },
		{ expanded: false, isPartial: false },
		testTheme,
		context({ isPartial: false, isError: true, state, args, lastComponent: partialRes }),
	);
	const errLines = plain(errRes.render(80));
	const combined = [...callLines, ...errLines];
	assert.equal(combined.length, 4);
	assert.ok(!combined.some((l) => l.trim() === "┃"), "no blank ┃ separator rows in compact error output");
	assert.match(combined[0], /┃ ✗ Ran Check lint/);
	assert.match(combined[1], /echo oops >&2; exit 2/);
	assert.match(combined[2], /oops/);
	assert.match(combined[3], /Command exited with code 2/);
});

test("compact failed tools keep normal preview limits and reveal the full result on expansion", () => {
	const cfg = parseCompactConfig(false);
	const { renderCall, renderResult } = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => cfg);
	assert.ok(renderCall && renderResult);
	const args = { command: "setup\nbuild\ncheck-last-step" };
	const output = { content: [text("first diagnostic\n" + "details\n".repeat(600) + "last diagnostic\n\nCommand exited with code 2")], details: {} };
	const ctx = context({ args, isError: true });
	const render = () => plain([
		...renderCall(args, testTheme, ctx).render(80),
		...renderResult(output, ctx, testTheme, ctx).render(80),
	]);
	const normal = render();
	cfg.enabled = true;
	const compact = render();
	assert.deepEqual(compact, normal.filter(row => row.trim() !== "┃"));
	assert.doesNotMatch(compact.join("\n"), /check-last-step|first diagnostic/);
	assert.match(compact.join("\n"), /last diagnostic\n.*Command exited with code 2/);
	ctx.expanded = true;
	const expanded = render().join("\n");
	assert.match(expanded, /check-last-step/);
	assert.match(expanded, /first diagnostic/);
	assert.doesNotMatch(expanded, /… more/);
});

test("failed direct Bash keeps the normal error preview and can expand in compact mode", t => {
	const key = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const globals = globalThis as Record<symbol, unknown>;
	const previous = globals[key];
	globals[key] = testTheme;
	t.after(() => { globals[key] = previous; });
	const chat = new Container();
	const tui = makeTui(chat);
	const cfg = parseCompactConfig(true);
	const transcript = makeTranscript(tui, () => cfg);
	t.after(() => transcript.dispose());
	(transcript as unknown as { chat: Container }).chat = chat;
	for (const exitCode of [1, 0]) {
		const bash = new BashExecutionComponent("run-tests", tui, false, 1);
		bash.appendOutput("first diagnostic\nsecond\nthird\nlast\n");
		bash.setComplete(exitCode, false);
		chat.addChild(bash);
		transcript.prepare(undefined);
		cfg.enabled = false;
		const normal = plain(bash.render(80));
		cfg.enabled = true;
		const compact = plain(bash.render(80));
		if (exitCode) {
			assert.deepEqual(compact, normal);
			assert.match(compact.join("\n"), /first diagnostic[\s\S]*exit code 1/);
		} else {
			assert.doesNotMatch(compact.join("\n"), /first diagnostic/);
		}
		bash.setExpanded(true);
		assert.match(plain(bash.render(80)).join("\n"), /first diagnostic/);
	}
});

test("compact ThinkingTranscript groups consecutive same-phase tools, preserves error spacing, supports click & Ctrl+O, and restores on dispose", () => {
	const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[THEME_KEY];
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = theme;
	try {
		const chat = new Container();
		const tui = makeTui(chat);
		let cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);

		const makeTool = (name: string, path: string, isError = false) => {
			const renderer = resolveToolRenderer(name, () => undefined, () => true, undefined, () => cfg);
			const def = { name, label: name, description: name, parameters: {}, execute: async () => ({ content: [], details: {} }), ...renderer };
			const comp = new ToolExecutionComponent(name, `${name}-${path}`, { path }, { outputPad: 1 }, def as never, tui, "/tmp");
			comp.updateResult({ content: [text(isError ? "boom\nCommand exited with code 1" : "ok")], details: {}, isError }, false);
			return comp;
		};

		const t1 = makeTool("read", "a.ts");
		// Pi leaves a zero-height AssistantMessageComponent between sequential tool calls.
		const emptyAssistant = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
		emptyAssistant.updateContent({
			role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "toolCall", id: "read-b.ts", name: "read", arguments: { path: "b.ts" } }],
		}, false);
		const t2 = makeTool("read", "b.ts");
		const tErr = makeTool("bash", "fail", true);
		const t3 = makeTool("read", "c.ts");
		chat.addChild(t1);
		chat.addChild(emptyAssistant);
		chat.addChild(t2);
		chat.addChild(tErr);
		chat.addChild(t3);

		// Attach chatContainer via internal property (matching prepare() lookup when header is absent)
		(transcript as unknown as { chat: Container }).chat = chat;
		const origRenderT2 = t2.render;
		const origMouseT2 = t2.handleMouse;
		transcript.prepare(undefined);

		// Consecutive read tools (t1 + emptyAssistant + t2) collapse into 1 grouped row; follower returns EMPTY_LINES
		const leaderCollapsed = plain(t1.render(80));
		assert.equal(leaderCollapsed.length, 2);
		assert.equal(leaderCollapsed[0], "");
		assert.match(leaderCollapsed[1], /│ ✓ Read 2 files · a\.ts, b\.ts/);
		assert.equal(t2.render(80), EMPTY_LINES);
		// Failed tool keeps leading spacer; tool after failed tool also keeps leading spacer
		assert.equal(plain(tErr.render(80))[0], "");
		assert.equal(plain(t3.render(80))[0], "");

		// Clicking collapsed group summary row (y=1) expands the group to header + member rows
		const expandHit = t1.handleMouse({ type: "click", button: "left", x: 6, y: 1, screenX: 6, screenY: 1, width: 80, height: 2, shift: false, alt: false, ctrl: false });
		assert.equal(expandHit?.handled, true);
		const leaderExpanded = plain(t1.render(80));
		assert.equal(leaderExpanded.length, 3);
		assert.match(leaderExpanded[1], /│ ▾ Read 2 files/);
		assert.match(leaderExpanded[2], /│ ✓ Read a\.ts/);
		const t2Expanded = plain(t2.render(80));
		assert.equal(t2Expanded.length, 1);
		assert.match(t2Expanded[0], /│ ✓ Read b\.ts/);

		// Clicking member t2 (row 0) inside expanded group expands t2 natively
		const memberHit = t2.handleMouse({ type: "click", button: "left", x: 4, y: 0, screenX: 4, screenY: 3, width: 80, height: 1, shift: false, alt: false, ctrl: false });
		assert.equal(memberHit?.handled, true);
		assert.equal((t2 as unknown as { expanded: boolean }).expanded, true);

		// Clicking ▾ header collapses the entire group AND resets individually-expanded t2
		const collapseHit = t1.handleMouse({ type: "click", button: "left", x: 6, y: 1, screenX: 6, screenY: 1, width: 80, height: leaderExpanded.length, shift: false, alt: false, ctrl: false });
		assert.equal(collapseHit?.handled, true);
		assert.equal((t2 as unknown as { expanded: boolean }).expanded, false);
		assert.equal(t2.render(80), EMPTY_LINES);

		// Ctrl+O global expand breaks grouping; setExpanded(false) re-folds cleanly
		t1.setExpanded(true);
		t2.setExpanded(true);
		assert.ok(plain(t1.render(80)).some((l) => l.includes("Read a.ts")));
		assert.ok(!plain(t1.render(80)).some((l) => l.includes("▾ Read 2 files")));
		assert.ok(plain(t2.render(80)).some((l) => l.includes("Read b.ts")));
		t1.setExpanded(false);
		t2.setExpanded(false);
		assert.match(plain(t1.render(80))[1], /│ ✓ Read 2 files/);
		assert.equal(t2.render(80), EMPTY_LINES);

		// Live toggle off via invalidateAll() restores ungrouped individual rows immediately
		cfg = { enabled: false, streamingPreview: true };
		transcript.invalidateAll();
		assert.equal(plain(t2.render(80))[0], "");
		assert.match(plain(t2.render(80))[1], /Read b\.ts/);

		// Live toggle back on re-groups immediately
		cfg = { enabled: true, streamingPreview: true };
		transcript.invalidateAll();
		assert.match(plain(t1.render(80))[1], /│ ✓ Read 2 files/);
		assert.equal(t2.render(80), EMPTY_LINES);

		// dispose() restores original render & handleMouse methods cleanly
		transcript.dispose();
		assert.equal(t2.render, origRenderT2);
		assert.equal(t2.handleMouse, origMouseT2);
	} finally {
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
	}
});

test("compact mode shortens the prompt preview but keeps spacing around Thought and Worked for", () => {
	const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[THEME_KEY];
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = theme;
	try {
		const chat = new Container();
		const tui = makeTui(chat);
		let cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		// 1. User prompt collapses >2 lines to 2 lines in compact mode (vs 3 in default)
		const user = new UserMessageComponent("line one\nline two\nline three\nline four", mdTheme, 1);
		chat.addChild(user);
		// 2. Assistant message with collapsed thinking followed by text
		const msg: AssistantMessage = {
			role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: "thinking", thinking: "a\nb\nc" },
				{ type: "text", text: "Answer line" },
			],
		};
		const assistant = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
		chat.addChild(assistant);
		// Pi provides the leading spacer on custom entries and before the next prompt.
		const workEntry = Object.assign(new Container(), {
			entry: { type: "custom", id: "w1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-slate-ui:work-duration", data: { ms: 42, aborted: false } },
			hasContent: () => true,
			outputPad: 1,
		});
		workEntry.addChild(new Spacer(1));
		workEntry.addChild(new Text("· Worked for 42ms", 0, 0));
		chat.addChild(workEntry);
		chat.addChild(new Spacer(1));
		chat.addChild(new UserMessageComponent("Next prompt", mdTheme, 1));

		transcript.prepare(undefined);
		assistant.updateContent(msg, false);

		const compactUserRows = plain(user.render(80));
		assert.equal(compactUserRows.length, 2);
		assert.match(compactUserRows[1], /…/);

		const assertSpacing = () => {
			const rows = plain(chat.render(80)).slice(user.render(80).length);
			assert.deepEqual(rows.slice(0, -1).map(row => row.trim()), [
				"", "◇ Thought", "", "Answer line", "", "· Worked for 42ms", "",
			]);
			assert.match(rows.at(-1)!, /Next prompt/);
		};
		assertSpacing();
		cfg = { enabled: false, streamingPreview: true };
		transcript.invalidateAll();
		assert.equal(plain(user.render(80)).length, 3);
		assertSpacing();

		transcript.dispose();
	} finally {
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
	}
});

function withSlateTheme<T>(fn: () => T): T {
	const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[THEME_KEY];
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = theme;
	try {
		return fn();
	} finally {
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
	}
}

function makeAssistantMessage(parts: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage {
	return {
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason, timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: parts,
	};
}

function makeCompactTool(
	name: string,
	args: Record<string, unknown>,
	cfg: () => CompactConfig,
	tui: TUI,
	opts: { isError?: boolean; isPartial?: boolean; details?: Record<string, unknown>; durationMs?: number; output?: string; native?: () => Text } = {},
) {
	const next = opts.native
		? () => ({ renderResult: () => opts.native!() })
		: () => undefined;
	const renderer = resolveToolRenderer(name, next, () => tui.mode !== "regular", undefined, cfg);
	const def = { name, label: name, description: name, parameters: {}, execute: async () => ({ content: [], details: {} }), ...renderer };
	const comp = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { outputPad: 1 }, def as never, tui, "/repo");
	comp.markExecutionStarted();
	comp.setArgsComplete();
	if (!opts.isPartial || opts.output !== undefined) {
		comp.updateResult(
			{ content: [text(opts.output ?? "ok")], details: opts.details ?? {}, isError: Boolean(opts.isError), durationMs: opts.durationMs },
			Boolean(opts.isPartial),
		);
	}
	return comp;
}

function makeMouseClick(x: number, y: number, width: number, height: number) {
	return { type: "click" as const, button: "left" as const, x, y, screenX: x, screenY: y, width, height, shift: false, alt: false, ctrl: false };
}

test("toolCompactPhase classifies explore, mutate, exec, and excludes SKILL.md and non-phase tools", () => {
	assert.equal(toolCompactPhase("read", { path: "src/index.ts" }), "explore");
	assert.equal(toolCompactPhase("read", { path: "/skills/demo/SKILL.md" }), undefined);
	assert.equal(toolCompactPhase("grep", { pattern: "foo" }), "explore");
	assert.equal(toolCompactPhase("find", { pattern: "*.ts" }), "explore");
	assert.equal(toolCompactPhase("ls", { path: "src" }), "explore");
	assert.equal(toolCompactPhase("edit", { path: "src/index.ts" }), "mutate");
	assert.equal(toolCompactPhase("write", { path: "src/new.ts" }), "mutate");
	assert.equal(toolCompactPhase("bash", { command: "npm test" }), "exec");
	assert.equal(toolCompactPhase("codemode", { code: "return 1" }), "exec");
	assert.equal(toolCompactPhase("Agent", { prompt: "hi" }), undefined);
	assert.equal(toolCompactPhase("mcp__github__list_issues", {}), undefined);
});

test("compact semantic-phase grouping aggregates explore, mutate diffs, exec durations, and breaks on non-phase/native tools", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		// Explore phase: ls + grep + read (duplicate basename disambiguated)
		const e1 = makeCompactTool("ls", { path: "src" }, () => cfg, tui);
		const e2 = makeCompactTool("grep", { pattern: "foo", path: "src" }, () => cfg, tui);
		const e3 = makeCompactTool("read", { path: "src/a/index.ts" }, () => cfg, tui);
		const e4 = makeCompactTool("read", { path: "src/b/index.ts" }, () => cfg, tui);
		// Mutate phase: edit + write (sum diffs + write lines)
		const m1 = makeCompactTool("edit", { path: "src/thinking.ts" }, () => cfg, tui, {
			details: { diff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new1\n+new2\n" },
		});
		const m2 = makeCompactTool("write", { path: "src/new.ts", content: "line1\nline2\nline3\n" }, () => cfg, tui);
		// Exec phase: bash + codemode (sum duration >= 1s)
		const x1 = makeCompactTool("bash", { command: "# Summary: Build\nnpm run build" }, () => cfg, tui, { durationMs: 1200 });
		const x2 = makeCompactTool("codemode", { code: "// Summary: Check\nreturn 1" }, () => cfg, tui, { durationMs: 900 });
		// Non-phase tool breaks groups + single tool stays ungrouped
		const single1 = makeCompactTool("read", { path: "README.md" }, () => cfg, tui);
		const skillRead = makeCompactTool("read", { path: "skills/foo/SKILL.md" }, () => cfg, tui);
		const single2 = makeCompactTool("read", { path: "DESIGN.md" }, () => cfg, tui);
		const agentTool = makeCompactTool("Agent", { prompt: "review" }, () => cfg, tui, { output: "done" });
		// native-UI tool breaks groups even when the tool name is in a compact phase
		const native1 = makeCompactTool("read", { path: "one.ts" }, () => cfg, tui);
		(native1 as unknown as { resultRendererComponent?: { nativeBody?: unknown } }).resultRendererComponent = { nativeBody: {} };
		const native2 = makeCompactTool("read", { path: "two.ts" }, () => cfg, tui);

		for (const c of [e1, e2, e3, e4, m1, m2, x1, x2, single1, skillRead, single2, agentTool, native1, native2]) {
			chat.addChild(c);
		}
		transcript.prepare(undefined);

		const lines = plain(chat.render(100));
		assert.match(lines.find((l) => l.includes("Explored")) ?? "", /Explored 4 steps · a\/index\.ts, b\/index\.ts/);
		assert.match(lines.find((l) => l.includes("Edited")) ?? "", /Edited 2 files · thinking\.ts, new\.ts \+5 -1/);
		assert.match(lines.find((l) => l.includes("Ran 2 commands")) ?? "", /Ran 2 commands · Build, Check · 2\.1s/);
		// SKILL.md, Agent, and native tool remain ungrouped
		assert.ok(lines.some((l) => l.includes("Skill foo")));
		assert.ok(lines.some((l) => l.includes("README.md")));
		assert.ok(lines.some((l) => l.includes("DESIGN.md")));
		assert.ok(lines.some((l) => l.includes("one.ts")));
		assert.ok(lines.some((l) => l.includes("two.ts")));
		assert.ok(!lines.some((l) => l.includes("Read 2 files")));
		transcript.dispose();
	});
});

test("visible thoughts keep a blank row between text and a single tool in both TUI modes", () => {
	withSlateTheme(() => {
		for (const mode of ["fullscreen", "regular"] as const) {
			const chat = new Container();
			const tui = makeTui(chat, mode);
			const cfg = () => ({ enabled: true, streamingPreview: true });
			const transcript = makeTranscript(tui, cfg);
			(transcript as unknown as { chat: Container }).chat = chat;
			const thought = { type: "thinking" as const, thinking: "plan" };
			const message = makeAssistantMessage([text("Start"), thought, text("Continue")]);
			chat.addChild(new AssistantMessageComponent(message, false, mdTheme, "Thought", 1, []));
			chat.addChild(new AssistantMessageComponent(makeAssistantMessage([thought]), false, mdTheme, "Thought", 1, []));
			chat.addChild(makeCompactTool("read", { path: "a.ts" }, cfg, tui));
			transcript.prepare(undefined);

			const rows = plain(chat.render(80)).map(row => row.trim());
			assert.deepEqual(rows.slice(0, -1), ["", "Start", "", "◇ Thought", "", "Continue", "", "◇ Thought", ""]);
			assert.match(rows.at(-1)!, /Read a\.ts/);
			transcript.dispose();
		}
	});
});

test("compact groups fold thoughts and preserve spacing around visible thoughts", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const addThought = (textBody: string, stopReason: AssistantMessage["stopReason"] = "toolUse") => {
			const comp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
			chat.addChild(comp);
			transcript.prepare(undefined);
			const msg = makeAssistantMessage([
				{ type: "thinking", thinking: textBody },
				{ type: "toolCall", id: `tc-${Math.random()}`, name: "read", arguments: {} },
			], stopReason);
			transcript.timings.resetMessage();
			transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
			transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: textBody, partial: msg });
			comp.updateContent(msg, false);
			return comp;
		};

		const thLead = addThought("Leading plan");
		const r1 = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui);
		chat.addChild(r1);
		const thBridge = addThought("Bridge note");
		const r2 = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		chat.addChild(r2);
		const m1 = makeCompactTool("edit", { path: "c.ts" }, () => cfg, tui, { details: { diff: "+x\n" } });
		chat.addChild(m1);
		const thStandalone = addThought("After edit");
		const answer = new AssistantMessageComponent(makeAssistantMessage([{ type: "text", text: "Done." }], "stop"), false, mdTheme, "Thought", 1, []);
		chat.addChild(answer);
		transcript.prepare(undefined);

		// Leading Thought is the group leader (1 row summary); bridged Thought & both reads are followers
		const collapsedLines = plain(chat.render(100));
		assert.equal(r1.render(100), EMPTY_LINES);
		assert.equal(thBridge.render(100), EMPTY_LINES);
		assert.equal(r2.render(100), EMPTY_LINES);
		assert.match(collapsedLines.find((l) => l.includes("Read 2 files")) ?? "", /│ ✓ Read 2 files · a\.ts, b\.ts/);
		// The edit, standalone thought and answer are separated by one blank row each.
		const editIdx = collapsedLines.findIndex((l) => l.includes("Edit c.ts"));
		const thoughtIdx = collapsedLines.findIndex((l) => l.includes("◇ Thought"));
		assert.equal(thoughtIdx, editIdx + 2);
		assert.equal(collapsedLines[thoughtIdx - 1], "");
		assert.equal(collapsedLines[thoughtIdx + 1], "");
		assert.match(collapsedLines[thoughtIdx + 2], /Done\./);

		// Clicking collapsed Thought leader expands group showing header + leading Thought + reads + bridge Thought
		const leaderRendered = plain(thLead.render(100));
		const leaderHeaderY = leaderRendered[0] === "" ? 1 : 0;
		const hit = thLead.handleMouse(makeMouseClick(6, leaderHeaderY, 100, leaderRendered.length));
		assert.equal(hit?.handled, true);
		const expandedLines = plain(chat.render(100));
		assert.ok(expandedLines.some((l) => l.includes("▾ Read 2 files")));
		const thoughts = expandedLines.flatMap((line, i) => line.includes("◇ Thought") ? [i] : []);
		assert.equal(thoughts.length, 3);
		for (const i of thoughts) {
			assert.equal(expandedLines[i - 1], "");
			assert.equal(expandedLines[i + 1], "");
			assert.ok(expandedLines[i - 2] && expandedLines[i + 2]);
		}

		// Click the leading Thought below the group header and spacer.
		const thoughtMemberY = thoughts[0];
		const hitThought = thLead.handleMouse(makeMouseClick(6, thoughtMemberY, 100, plain(thLead.render(100)).length));
		assert.equal(hitThought?.handled, true);
		const afterThoughtExpand = plain(chat.render(100));
		assert.ok(afterThoughtExpand.some((l) => l.includes("Leading plan")));

		// Only the label, not the leading spacer, toggles the standalone thought.
		const standaloneBefore = plain(thStandalone.render(100));
		assert.equal(standaloneBefore.length, 2);
		assert.equal(thStandalone.handleMouse(makeMouseClick(6, 0, 100, 2)), undefined);
		const hitStandalone = thStandalone.handleMouse(makeMouseClick(6, 1, 100, 2));
		assert.equal(hitStandalone?.handled, true);
		assert.ok(plain(thStandalone.render(100)).some((l) => l.includes("After edit")));
		transcript.dispose();
	});
});

test("compact streaming tool stays visible below settled group and folds incrementally on completion; errors break groups", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const r1 = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui);
		const r2 = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		const r3 = makeCompactTool("read", { path: "c.ts" }, () => cfg, tui, { isPartial: true, output: "reading c.ts..." });
		chat.addChild(r1);
		chat.addChild(r2);
		chat.addChild(r3);
		transcript.prepare(undefined);

		let lines = plain(chat.render(80));
		assert.ok(lines.some((l) => l.includes("Read 2 files")));
		assert.ok(lines.some((l) => l.includes("▸ Read c.ts")), `expected streaming read visible:\n${lines.join("\n")}`);

		// Settle r3 -> incrementally joins the same group
		r3.updateResult({ content: [text("ok")], details: {}, isError: false }, false);
		lines = plain(chat.render(80));
		assert.ok(lines.some((l) => l.includes("Read 3 files · a.ts, b.ts, c.ts")));
		assert.equal(r3.render(80), EMPTY_LINES);

		// Add failing bash then two more reads -> error breaks group with breathing room
		const err = makeCompactTool("bash", { command: "exit 2" }, () => cfg, tui, { isError: true, output: "boom\nCommand exited with code 2" });
		const r4 = makeCompactTool("read", { path: "d.ts" }, () => cfg, tui);
		const r5 = makeCompactTool("read", { path: "e.ts" }, () => cfg, tui);
		chat.addChild(err);
		chat.addChild(r4);
		chat.addChild(r5);
		transcript.prepare(undefined);

		lines = plain(chat.render(80));
		const errIdx = lines.findIndex((l) => l.includes("┃ ✗"));
		const r4Idx = lines.findIndex((l) => l.includes("Read 2 files · d.ts, e.ts"));
		assert.ok(errIdx > 0 && lines[errIdx - 1] === "", "failed tool preserves leading blank line");
		assert.ok(r4Idx > errIdx && lines[r4Idx - 1] === "", "group after failed tool preserves leading blank line");
		transcript.dispose();
	});
});

test("compact grouping keeps sticky-prompt row offsets exact across expand and collapse", () => {
	withSlateTheme(() => {
		const header = new Container();
		const top = new Container();
		top.addChild(header);
		const chat = new Container();
		const doc = new Container();
		doc.children = [top, new Container(), chat];
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const tui = {
			mode: "fullscreen",
			terminal: { rows: 24, columns: 80, write() {} },
			children: [doc],
			requestRender() {},
			getScreenLines: () => [],
		} as unknown as TUI;
		const transcript = makeTranscript(tui, () => cfg);

		const u1 = new UserMessageComponent("First prompt", mdTheme, 1);
		const r1 = makeCompactTool("read", { path: "one.ts" }, () => cfg, tui);
		const r2 = makeCompactTool("read", { path: "two.ts" }, () => cfg, tui);
		const r3 = makeCompactTool("read", { path: "three.ts" }, () => cfg, tui);
		const u2 = new UserMessageComponent("Second prompt", mdTheme, 1);
		for (const c of [u1, r1, r2, r3, u2]) chat.addChild(c);
		transcript.prepare(header);

		doc.render(80);
		const pCollapsed = collectUserPrompts(doc, 80);
		assert.ok(pCollapsed && pCollapsed.prompts.length === 2);
		const u2Collapsed = pCollapsed.prompts[1].startRow;

		// Expand group via click -> u2 shifts by exactly +3 rows (header + 2 previously hidden followers)
		r1.handleMouse(makeMouseClick(6, 1, 80, 2));
		doc.render(80);
		const pExpanded = collectUserPrompts(doc, 80);
		assert.ok(pExpanded && pExpanded.prompts.length === 2);
		assert.equal(pExpanded.prompts[1].startRow, u2Collapsed + 3);

		// Collapse back -> u2 returns to exact original row
		r1.handleMouse(makeMouseClick(6, 1, 80, 3));
		doc.render(80);
		const pBack = collectUserPrompts(doc, 80);
		assert.ok(pBack && pBack.prompts[1].startRow === u2Collapsed);
		transcript.dispose();
	});
});

test("compact mode does not retroactively group tools in regular mode", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat, "regular");
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const r1 = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui);
		const r2 = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		chat.addChild(r1);
		chat.addChild(r2);
		transcript.prepare(undefined);

		const lines = plain(chat.render(80));
		assert.ok(lines.some((l) => l.includes("Read a.ts")));
		assert.ok(lines.some((l) => l.includes("Read b.ts")));
		assert.ok(!lines.some((l) => l.includes("Read 2 files")));
		transcript.dispose();
	});
});

test("compact group summaries shrink cleanly across narrow widths without overflow", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const m1 = makeCompactTool("edit", { path: "src/very-long-component-name-one.ts" }, () => cfg, tui, { details: { diff: "+1\n+2\n-1\n" } });
		const m2 = makeCompactTool("edit", { path: "src/very-long-component-name-two.ts" }, () => cfg, tui, { details: { diff: "+3\n-2\n" } });
		const m3 = makeCompactTool("edit", { path: "src/very-long-component-name-three.ts" }, () => cfg, tui, { details: { diff: "+1\n" } });
		const x1 = makeCompactTool("bash", { command: "# Summary: Run full verification suite\nnpm test" }, () => cfg, tui, { durationMs: 4200 });
		const x2 = makeCompactTool("bash", { command: "# Summary: Build production bundle\nnpm run build" }, () => cfg, tui, { durationMs: 3100 });
		for (const c of [m1, m2, m3, x1, x2]) chat.addChild(c);
		transcript.prepare(undefined);

		for (const width of [100, 80, 60, 38, 24]) {
			const lines = chat.render(width);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `width ${width} overflow: ${stripTerminalSequences(line)}`);
			}
			if (width === 38) {
				const editRow = plain(lines).find((l) => l.includes("Edited")) ?? "";
				assert.match(editRow, /\+4 -2/, `diff counts preserved at 38 cols: ${editRow}`);
			}
		}
		transcript.dispose();
	});
});

test("compact grouped Scenario A reduces Tier 3 rows by >=50% and fits inside 80x24 viewport", () => {
	withSlateTheme(() => {
		const run = (compactEnabled: boolean) => {
			const chat = new Container();
			const tui = makeTui(chat);
			const cfg: CompactConfig = { enabled: compactEnabled, streamingPreview: true };
			const transcript = makeTranscript(tui, () => cfg);
			(transcript as unknown as { chat: Container }).chat = chat;

			const addThought = (textBody: string) => {
				const comp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
				chat.addChild(comp);
				transcript.prepare(undefined);
				const msg = makeAssistantMessage([{ type: "thinking", thinking: textBody }]);
				transcript.timings.resetMessage();
				transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
				transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: textBody, partial: msg });
				comp.updateContent(msg, false);
				return comp;
			};

			const user = new UserMessageComponent("Fix the compact spacing bug when a tool fails after several reads and verify with tests.", mdTheme, 1);
			chat.addChild(user);
			addThought("Inspect thinking.ts and tools.ts.");
			chat.addChild(makeCompactTool("ls", { path: "src" }, () => cfg, tui));
			chat.addChild(makeCompactTool("grep", { pattern: "decorateToolSpacing", path: "src" }, () => cfg, tui));
			chat.addChild(makeCompactTool("read", { path: "src/thinking.ts" }, () => cfg, tui));
			chat.addChild(makeCompactTool("read", { path: "src/tools.ts" }, () => cfg, tui));
			chat.addChild(makeCompactTool("find", { pattern: "*.test.ts", path: "test" }, () => cfg, tui));
			chat.addChild(makeCompactTool("read", { path: "test/compact.test.ts" }, () => cfg, tui));
			addThought("Edit both files.");
			chat.addChild(makeCompactTool("read", { path: "src/thinking.ts" }, () => cfg, tui));
			chat.addChild(makeCompactTool("edit", { path: "src/thinking.ts" }, () => cfg, tui, { details: { diff: "-a\n+b\n+c\n" } }));
			chat.addChild(makeCompactTool("edit", { path: "test/compact.test.ts" }, () => cfg, tui, { details: { diff: "+t\n" } }));
			chat.addChild(makeCompactTool("bash", { command: "# Summary: Run unit tests\nnpm test" }, () => cfg, tui, { durationMs: 2400 }));
			addThought("Summarize fix.");
			const answer = new AssistantMessageComponent(
				makeAssistantMessage([{ type: "text", text: "Fixed `decorateToolSpacing` in `src/thinking.ts`.\n\n- Kept `┃` error rail\n- Added regression test" }], "stop"),
				false, mdTheme, "Thought", 1, [],
			);
			chat.addChild(answer);
			const work = Object.assign(new Container(), {
				entry: { type: "custom", id: "w1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-slate-ui:work-duration", data: { ms: 18400, aborted: false } },
				hasContent: () => true,
				outputPad: 1,
			});
			work.addChild(new Spacer(1));
			work.addChild(new Text("· Worked for 18.4s", 0, 0));
			chat.addChild(work);
			transcript.prepare(undefined);

			const total = chat.render(80).length;
			const t1 = user.render(80).length + answer.render(80).length;
			transcript.dispose();
			return { total, t1, t3: total - t1 };
		};

		const regularCompactBaselineT3 = 17; // Audited pre-grouping compact Scenario A T3 rows at 80 cols
		const grouped = run(true);
		const normal = run(false);
		assert.ok(grouped.t3 <= regularCompactBaselineT3 * 0.5, `expected >=50% T3 drop vs pre-grouping compact (17), got ${grouped.t3} (normal=${normal.t3})`);
		assert.ok(grouped.total <= 19, `expected Scenario A to fit inside 80x24 viewport (<=19 rows), got ${grouped.total}`);
	});
});

test("compact explore grouping distinguishes directories and search scopes from files", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		// ls src + ls test -> Listed 2 directories (NOT Explored 2 files)
		chat.addChild(makeCompactTool("ls", { path: "src" }, () => cfg, tui));
		chat.addChild(makeCompactTool("ls", { path: "test" }, () => cfg, tui));
		// Edit breaks the explore group
		chat.addChild(makeCompactTool("edit", { path: "README.md" }, () => cfg, tui, { details: { diff: "+x\n" } }));
		// ls + grep -> Explored 2 steps (NOT files)
		chat.addChild(makeCompactTool("ls", { path: "docs" }, () => cfg, tui));
		chat.addChild(makeCompactTool("grep", { pattern: "foo", path: "src" }, () => cfg, tui));
		transcript.prepare(undefined);

		const lines = plain(chat.render(100));
		assert.ok(lines.some((l) => /│ ✓ Listed 2 directories · src, test/.test(l)), lines.join("\n"));
		assert.ok(lines.some((l) => /│ ✓ Explored 2 steps · docs, src/.test(l)), lines.join("\n"));
		assert.ok(!lines.some((l) => l.includes("2 files")), lines.join("\n"));
		transcript.dispose();
	});
});

test("compact grouping breaks on truncation, fullOutputPath, fullOutputError, codemode subcall errors, imageUnsupportedByModel, and hidden images", () => {
	const cases: Array<{ label: string; name: string; args: Record<string, unknown>; opts: Parameters<typeof makeCompactTool>[4]; expected: RegExp }> = [
		{
			label: "truncation.truncated",
			name: "read",
			args: { path: "big.txt" },
			opts: { details: { truncation: { truncated: true } } },
			expected: /Output truncated by tool/,
		},
		{
			label: "fullOutputPath",
			name: "bash",
			args: { command: "echo big" },
			opts: { details: { fullOutputPath: "/tmp/out.log" } },
			expected: /Full output · \/tmp\/out\.log/,
		},
		{
			label: "fullOutputError",
			name: "bash",
			args: { command: "echo fail-save" },
			opts: { details: { fullOutputError: "disk full" } },
			expected: /Could not save full output · disk full/,
		},
		{
			label: "codemode subcall error",
			name: "codemode",
			args: { code: "return 1" },
			opts: { details: { calls: [{ name: "read", status: "ok" }, { name: "bash", status: "error" }] } },
			expected: /1 failed/,
		},
		{
			label: "imageUnsupportedByModel",
			name: "read",
			args: { path: "shot.png" },
			opts: { details: { imageUnsupportedByModel: "text-only-model" } },
			expected: /text-only-model received an image placeholder/,
		},
	];

	for (const tc of cases) {
		withSlateTheme(() => {
			const chat = new Container();
			const tui = makeTui(chat);
			const cfg: CompactConfig = { enabled: true, streamingPreview: true };
			const transcript = makeTranscript(tui, () => cfg);
			(transcript as unknown as { chat: Container }).chat = chat;

			const first = makeCompactTool(tc.name, tc.args, () => cfg, tui, tc.opts);
			const second = makeCompactTool(tc.name, tc.name === "codemode" ? { code: "return 2" } : tc.name === "bash" ? { command: "echo ok" } : { path: "other.txt" }, () => cfg, tui);
			chat.addChild(first);
			chat.addChild(second);
			transcript.prepare(undefined);

			const lines = plain(chat.render(100)).join("\n");
			assert.match(lines, tc.expected, `${tc.label}: warning missing:\n${lines}`);
			assert.doesNotMatch(lines, /Read 2 files|Ran 2 commands|Ran 2 Code Mode scripts/, `${tc.label}: must break grouping:\n${lines}`);
			transcript.dispose();
		});
	}

	// Image content block with showImages: false (imageComponents is empty!)
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const renderer = resolveToolRenderer("read", () => undefined, () => true, undefined, () => cfg);
		const def = { name: "read", label: "read", description: "read", parameters: {}, execute: async () => ({ content: [], details: {} }), ...renderer };
		const imgTool = new ToolExecutionComponent("read", "img-1", { path: "pic.png" }, { outputPad: 1, showImages: false }, def as never, tui, "/repo");
		imgTool.updateResult({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], details: {}, isError: false }, false);
		const otherTool = makeCompactTool("read", { path: "notes.txt" }, () => cfg, tui);
		chat.addChild(imgTool);
		chat.addChild(otherTool);
		transcript.prepare(undefined);

		const lines = plain(chat.render(100)).join("\n");
		assert.match(lines, /1 image/, `hidden image signal missing:\n${lines}`);
		assert.doesNotMatch(lines, /Read 2 files/, `hidden image must break grouping:\n${lines}`);
		transcript.dispose();
	});
});

test("compact group summaries sanitize newlines, tabs, and ANSI escapes from paths", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		chat.addChild(makeCompactTool("read", { path: "dir/bad\n\t\x1b[31mred.ts" }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: "dir/other.ts" }, () => cfg, tui));
		transcript.prepare(undefined);

		const rendered = chat.render(100);
		assert.equal(rendered.length, 2);
		const row = rendered[1];
		assert.ok(!row.includes("\n"), `unexpected newline in row: ${JSON.stringify(row)}`);
		assert.ok(!row.includes("\t"), `unexpected tab in row: ${JSON.stringify(row)}`);
		assert.ok(!row.includes("\x1b[31m"), `unexpected ANSI red in row: ${JSON.stringify(row)}`);
		assert.match(stripTerminalSequences(row), /Read 2 files/);
		transcript.dispose();
	});
});

test("compact expanded group keeps header when expanding first member tool or member thoughts, and header click collapses all", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		// 3-item mutate group: expanding first tool must keep ▾ header and must not auto-refold items 2 & 3
		const m1 = makeCompactTool("edit", { path: "first.ts" }, () => cfg, tui, { details: { diff: "+a\n-b\n" } });
		const m2 = makeCompactTool("edit", { path: "second.ts" }, () => cfg, tui, { details: { diff: "+c\n" } });
		const m3 = makeCompactTool("edit", { path: "third.ts" }, () => cfg, tui, { details: { diff: "+d\n" } });
		chat.addChild(m1);
		chat.addChild(m2);
		chat.addChild(m3);
		transcript.prepare(undefined);

		// Expand group
		let lines = chat.render(100);
		assert.match(plain(lines)[1], /│ ✓ Edited 3 files/);
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		lines = chat.render(100);
		assert.match(plain(lines)[1], /│ ▾ Edited 3 files/);

		// Click first member tool (row 2 = spacer(0) + header(1) + m1(2))
		chat.handleMouse(makeMouseClick(6, 2, 100, lines.length));
		lines = chat.render(100);
		const afterFirst = plain(lines).join("\n");
		assert.match(afterFirst, /│ ▾ Edited 3 files/, `header disappeared after expanding first tool:\n${afterFirst}`);
		assert.ok((m1 as unknown as { expanded: boolean }).expanded, "first tool should be expanded");
		assert.match(afterFirst, /Edit second\.ts/, `second tool auto-refolded:\n${afterFirst}`);
		assert.match(afterFirst, /Edit third\.ts/, `third tool auto-refolded:\n${afterFirst}`);
		assert.doesNotMatch(afterFirst, /Edited 2 files/, `remaining tools auto-refolded:\n${afterFirst}`);

		// Click ▾ header -> collapses entire group and resets first tool
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		lines = chat.render(100);
		assert.match(plain(lines)[1], /│ ✓ Edited 3 files/);
		assert.equal((m1 as unknown as { expanded: boolean }).expanded, false);
		assert.equal(m2.render(100), EMPTY_LINES);
		assert.equal(m3.render(100), EMPTY_LINES);
		transcript.dispose();
	});

	// Leading & bridged Thoughts stay inside expanded group and collapse cleanly on ▾ header click
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const addThought = (body: string) => {
			const comp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
			chat.addChild(comp);
			transcript.prepare(undefined);
			const msg = makeAssistantMessage([
				{ type: "thinking", thinking: body },
				{ type: "toolCall", id: `tc-${body}`, name: "read", arguments: {} },
			]);
			transcript.timings.resetMessage();
			transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
			transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: body, partial: msg });
			comp.updateContent(msg, false);
			return comp;
		};

		const thLead = addThought("lead-secret-reasoning");
		const r1 = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui);
		chat.addChild(r1);
		const thBridge = addThought("bridge-secret-reasoning");
		const r2 = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		chat.addChild(r2);
		transcript.prepare(undefined);

		// Expand group
		let lines = chat.render(100);
		assert.match(plain(lines)[1], /│ ✓ Read 2 files/);
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		lines = chat.render(100);
		assert.match(plain(lines)[1], /│ ▾ Read 2 files/);

		// Expand bridged Thought
		const bridgeRow = plain(lines).findLastIndex(l => l.includes("◇ Thought"));
		chat.handleMouse(makeMouseClick(6, bridgeRow, 100, lines.length));
		lines = chat.render(100);
		assert.ok(plain(lines).some((l) => l.includes("▾ Read 2 files")), `header lost after expanding bridged thought:\n${plain(lines).join("\n")}`);
		assert.ok(plain(lines).some((l) => l.includes("bridge-secret-reasoning")));

		// Expand leading Thought
		const leadRow = plain(lines).findIndex((l) => l.includes("◇ Thought"));
		chat.handleMouse(makeMouseClick(6, leadRow, 100, lines.length));
		lines = chat.render(100);
		assert.ok(plain(lines).some((l) => l.includes("▾ Read 2 files")), `header lost after expanding lead thought:\n${plain(lines).join("\n")}`);
		assert.ok(plain(lines).some((l) => l.includes("lead-secret-reasoning")));

		// Click ▾ header -> collapses group AND both expanded Thoughts with zero leaked text
		const headerRow = plain(lines).findIndex((l) => l.includes("▾ Read 2 files"));
		chat.handleMouse(makeMouseClick(6, headerRow, 100, lines.length));
		lines = chat.render(100);
		const finalPlain = plain(lines).join("\n");
		assert.match(finalPlain, /│ ✓ Read 2 files/);
		assert.ok(!finalPlain.includes("lead-secret-reasoning"), `lead thought remained visible:\n${finalPlain}`);
		assert.ok(!finalPlain.includes("bridge-secret-reasoning"), `bridge thought remained visible:\n${finalPlain}`);
		assert.equal(thBridge.render(100), EMPTY_LINES);
		assert.equal(r1.render(100), EMPTY_LINES);
		assert.equal(r2.render(100), EMPTY_LINES);
		void thLead;
		transcript.dispose();
	});
});

test("compact timing-only empty thinking bridges cleanly when settled and breaks group while active", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const r1 = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui);
		chat.addChild(r1);
		const asst = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
		chat.addChild(asst);
		transcript.prepare(undefined);

		const msg = makeAssistantMessage([
			{ type: "thinking", thinking: "" },
			{ type: "toolCall", id: "r2", name: "read", arguments: { path: "b.ts" } },
		]);
		// Active empty thinking -> breaks group in chronological order
		transcript.timings.resetMessage();
		transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
		asst.updateContent(msg, true);
		const r2 = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		chat.addChild(r2);
		transcript.prepare(undefined);

		let lines = plain(chat.render(100));
		assert.ok(lines.some((l) => l.includes("Read a.ts")));
		assert.ok(lines.some((l) => l.includes("Thinking…")));
		assert.ok(lines.some((l) => l.includes("Read b.ts")));
		assert.ok(!lines.some((l) => l.includes("Read 2 files")), lines.join("\n"));

		// Settled timing-only empty thinking -> folds cleanly with NO stray ◇ Thought · 0.0s or blank line
		transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: "", partial: msg });
		asst.updateContent(msg, false);
		lines = plain(chat.render(100));
		assert.deepEqual(lines, ["", "  │ ✓ Read 2 files · a.ts, b.ts"]);

		// Expanding group reveals Read a.ts, ◇ Thought · 0.0s, and Read b.ts in order
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		const expanded = plain(chat.render(100));
		const idxA = expanded.findIndex((l) => l.includes("Read a.ts"));
		const idxTh = expanded.findIndex((l) => l.includes("◇ Thought"));
		const idxB = expanded.findIndex((l) => l.includes("Read b.ts"));
		assert.ok(idxA > 0 && idxTh > idxA && idxB > idxTh, `expected order a -> thought -> b:\n${expanded.join("\n")}`);
		transcript.dispose();
	});
});

test("clicking a historical group does not redirect Ctrl+E away from the latest Thought", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const addThought = (body: string) => {
			const comp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
			chat.addChild(comp);
			transcript.prepare(undefined);
			const msg = makeAssistantMessage([
				{ type: "thinking", thinking: body },
				{ type: "toolCall", id: `tc-${body}`, name: "read", arguments: {} },
			]);
			transcript.timings.resetMessage();
			transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
			transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: body, partial: msg });
			comp.updateContent(msg, false);
			return comp;
		};

		addThought("old-thought-marker");
		chat.addChild(makeCompactTool("read", { path: "a.ts" }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: "b.ts" }, () => cfg, tui));
		const latestComp = addThought("latest-thought-marker");
		transcript.prepare(undefined);

		const keys = { getUserBindings: () => ({}) } as never;
		// First Ctrl+E expands latest thought; second collapses it.
		assert.equal(transcript.handleKey("\x05", keys), true);
		assert.ok(plain(latestComp.render(100)).some((l) => l.includes("latest-thought-marker")));
		assert.equal(transcript.handleKey("\x05", keys), true);
		assert.ok(!plain(latestComp.render(100)).some((l) => l.includes("latest-thought-marker")));

		// Click historical group to expand and collapse it.
		let lines = chat.render(100);
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		lines = chat.render(100);
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		chat.render(100);

		// Ctrl+E must still expand latest thought, NOT old-thought-marker.
		assert.equal(transcript.handleKey("\x05", keys), true);
		const after = plain(chat.render(100)).join("\n");
		assert.ok(after.includes("latest-thought-marker"), `latest thought did not expand:\n${after}`);
		assert.ok(!after.includes("old-thought-marker"), `old thought expanded instead:\n${after}`);
		transcript.dispose();
	});
});

test("independently expanded Thought stays outside adjacent group when group expands and collapses", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const th = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
		chat.addChild(th);
		transcript.prepare(undefined);
		const msg = makeAssistantMessage([
			{ type: "thinking", thinking: "independent-thought-text" },
			{ type: "toolCall", id: "tc-1", name: "read", arguments: {} },
		]);
		transcript.timings.resetMessage();
		transcript.timings.updateMessage(msg, { type: "thinking_start", contentIndex: 0, partial: msg });
		transcript.timings.updateMessage(msg, { type: "thinking_end", contentIndex: 0, content: "independent-thought-text", partial: msg });
		th.updateContent(msg, false);
		chat.addChild(makeCompactTool("read", { path: "a.ts" }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: "b.ts" }, () => cfg, tui));
		transcript.prepare(undefined);

		// Independently expand thought via Ctrl+E -> breaks outside group
		const keys = { getUserBindings: () => ({}) } as never;
		transcript.handleKey("\x05", keys);
		let lines = plain(chat.render(100));
		const thRow = lines.findIndex((l) => l.includes("independent-thought-text"));
		const grpRow = lines.findIndex((l) => l.includes("│ ✓ Read 2 files"));
		assert.ok(thRow >= 0 && grpRow > thRow, lines.join("\n"));

		// Expand adjacent Read 2 files group -> header must stay BELOW independent thought
		chat.handleMouse(makeMouseClick(6, grpRow, 100, lines.length));
		lines = plain(chat.render(100));
		const thRowAfterExp = lines.findIndex((l) => l.includes("independent-thought-text"));
		const hdrRowAfterExp = lines.findIndex((l) => l.includes("│ ▾ Read 2 files"));
		assert.ok(thRowAfterExp >= 0 && hdrRowAfterExp > thRowAfterExp, `group header jumped above independent thought:\n${lines.join("\n")}`);

		// Collapse group header -> independent thought MUST remain expanded
		chat.handleMouse(makeMouseClick(6, hdrRowAfterExp, 100, lines.length));
		lines = plain(chat.render(100));
		assert.ok(lines.some((l) => l.includes("independent-thought-text")), `independent thought disappeared:\n${lines.join("\n")}`);
		assert.ok(lines.some((l) => l.includes("│ ✓ Read 2 files")));
		transcript.dispose();
	});
});

test("global Ctrl+O breaks manually expanded groups while individual member clicks keep header", () => {
	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		let globalExpanded = false;
		const transcript = makeTranscript(tui, () => cfg, () => globalExpanded);
		(transcript as unknown as { chat: Container }).chat = chat;

		const m1 = makeCompactTool("edit", { path: "one.ts" }, () => cfg, tui, { details: { diff: "+a\n" } });
		const m2 = makeCompactTool("edit", { path: "two.ts" }, () => cfg, tui, { details: { diff: "+b\n" } });
		chat.addChild(m1);
		chat.addChild(m2);
		transcript.prepare(undefined);

		// Manually expand group and click EVERY member individually -> ▾ header stays visible
		let lines = chat.render(100);
		chat.handleMouse(makeMouseClick(6, 1, 100, lines.length));
		lines = chat.render(100);
		chat.handleMouse(makeMouseClick(6, 2, 100, lines.length));
		lines = chat.render(100);
		const m2Row = plain(lines).findIndex((l) => l.includes("Edit two.ts"));
		chat.handleMouse(makeMouseClick(6, m2Row, 100, lines.length));
		lines = chat.render(100);
		assert.ok(plain(lines).some((l) => l.includes("│ ▾ Edited 2 files")), `header lost after opening all members:\n${plain(lines).join("\n")}`);

		// Global Ctrl+O expand -> MUST break even manually expanded group
		globalExpanded = true;
		m1.setExpanded(true);
		m2.setExpanded(true);
		transcript.onGlobalToolsExpandedChange(true);
		const globalLines = plain(chat.render(100)).join("\n");
		assert.ok(!globalLines.includes("▾ Edited 2 files"), `global Ctrl+O left group header:\n${globalLines}`);
		assert.ok(globalLines.includes("Edit one.ts") && globalLines.includes("Edit two.ts"));

		// Global Ctrl+O collapse -> recovers folded group cleanly
		globalExpanded = false;
		m1.setExpanded(false);
		m2.setExpanded(false);
		transcript.onGlobalToolsExpandedChange(false);
		assert.match(plain(chat.render(100))[1], /│ ✓ Edited 2 files/);
		transcript.dispose();
	});
});

test("out-of-order parallel tool completion preserves expanded group and open member details", () => {
	withSlateTheme(() => {
		// Case 1: a.ts running, b.ts & c.ts settled and expanded -> a.ts finishes -> stays expanded as ▾ Read 3 files
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const a = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui, { isPartial: true, output: "reading a" });
		const b = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui, { output: "body-b" });
		const c = makeCompactTool("read", { path: "c.ts" }, () => cfg, tui, { output: "body-c" });
		chat.addChild(a);
		chat.addChild(b);
		chat.addChild(c);
		transcript.prepare(undefined);

		let lines = plain(chat.render(100));
		const bcRow = lines.findIndex((l) => l.includes("│ ✓ Read 2 files"));
		assert.ok(bcRow >= 0, lines.join("\n"));
		chat.handleMouse(makeMouseClick(6, bcRow, 100, lines.length));
		lines = plain(chat.render(100));
		assert.ok(lines.some((l) => l.includes("│ ▾ Read 2 files")));

		// Complete a.ts -> group MUST stay expanded as ▾ Read 3 files
		a.updateResult({ content: [text("body-a")], details: {}, isError: false }, false);
		lines = plain(chat.render(100));
		const textAfter = lines.join("\n");
		assert.ok(textAfter.includes("│ ▾ Read 3 files"), `expanded group collapsed on out-of-order completion:\n${textAfter}`);
		assert.ok(textAfter.includes("Read a.ts") && textAfter.includes("Read b.ts") && textAfter.includes("Read c.ts"));
		transcript.dispose();
	});

	withSlateTheme(() => {
		// Case 2: a.ts running, b/c/d settled and expanded with c's detail open -> a.ts finishes -> stays ▾ Read 4 files with c open
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const a = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui, { isPartial: true, output: "reading a" });
		const b = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui, { output: "body-b" });
		const c = makeCompactTool("read", { path: "c.ts" }, () => cfg, tui, { output: "body-c-detail" });
		const d = makeCompactTool("read", { path: "d.ts" }, () => cfg, tui, { output: "body-d" });
		chat.addChild(a);
		chat.addChild(b);
		chat.addChild(c);
		chat.addChild(d);
		transcript.prepare(undefined);

		let lines = plain(chat.render(100));
		const grpRow = lines.findIndex((l) => l.includes("│ ✓ Read 3 files"));
		chat.handleMouse(makeMouseClick(6, grpRow, 100, lines.length));
		lines = plain(chat.render(100));
		const cRow = lines.findIndex((l) => l.includes("Read c.ts"));
		chat.handleMouse(makeMouseClick(6, cRow, 100, lines.length));
		assert.ok(plain(chat.render(100)).some((l) => l.includes("body-c-detail")));

		a.updateResult({ content: [text("body-a")], details: {}, isError: false }, false);
		const after = plain(chat.render(100)).join("\n");
		assert.ok(after.includes("│ ▾ Read 4 files"), `group split on out-of-order completion:\n${after}`);
		assert.ok(after.includes("body-c-detail"), `open member detail lost:\n${after}`);
		assert.ok(after.includes("Read a.ts") && after.includes("Read b.ts") && after.includes("Read d.ts"));
		transcript.dispose();
	});

	withSlateTheme(() => {
		// Case 3: a.ts fails -> breaks before b/c without disrupting expanded [b, c]
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		const a = makeCompactTool("read", { path: "a.ts" }, () => cfg, tui, { isPartial: true, output: "reading a" });
		const b = makeCompactTool("read", { path: "b.ts" }, () => cfg, tui);
		const c = makeCompactTool("read", { path: "c.ts" }, () => cfg, tui);
		chat.addChild(a);
		chat.addChild(b);
		chat.addChild(c);
		transcript.prepare(undefined);

		let lines = plain(chat.render(100));
		const grpRow = lines.findIndex((l) => l.includes("│ ✓ Read 2 files"));
		chat.handleMouse(makeMouseClick(6, grpRow, 100, lines.length));

		a.updateResult({ content: [text("ENOENT")], details: {}, isError: true }, false);
		const after = plain(chat.render(100)).join("\n");
		assert.ok(after.includes("┃ ✗") && after.includes("ENOENT"));
		assert.ok(after.includes("│ ▾ Read 2 files"), after);
		transcript.dispose();
	});
});

test("compact path identity uses raw full paths while sanitizing display output", () => {
	const longPrefix = "d/".repeat(260); // 520 chars
	assert.equal(toolCompactPhase("read", { path: `${longPrefix}SKILL.md` }), undefined);

	withSlateTheme(() => {
		const chat = new Container();
		const tui = makeTui(chat);
		const cfg: CompactConfig = { enabled: true, streamingPreview: true };
		const transcript = makeTranscript(tui, () => cfg);
		(transcript as unknown as { chat: Container }).chat = chat;

		// ls {} (defaults to ".") + ls { path: "src" } -> Listed 2 directories · ., src
		chat.addChild(makeCompactTool("ls", {}, () => cfg, tui));
		chat.addChild(makeCompactTool("ls", { path: "src" }, () => cfg, tui));
		// Break with edit
		chat.addChild(makeCompactTool("edit", { path: `${longPrefix}one.ts` }, () => cfg, tui, { details: { diff: "+a\n" } }));
		chat.addChild(makeCompactTool("edit", { path: `${longPrefix}two.ts` }, () => cfg, tui, { details: { diff: "+b\n" } }));
		// Break with >512-char SKILL.md read
		chat.addChild(makeCompactTool("read", { path: `${longPrefix}SKILL.md` }, () => cfg, tui));
		// Two reads sharing >512-char prefix
		chat.addChild(makeCompactTool("read", { path: `${longPrefix}alpha.ts` }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: `${longPrefix}beta.ts` }, () => cfg, tui));
		// Break explore phase with a write, then trailing-space duplicate distinction for read and write
		chat.addChild(makeCompactTool("write", { path: "sep.ts", content: "0\n" }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: "a.ts" }, () => cfg, tui));
		chat.addChild(makeCompactTool("read", { path: "a.ts " }, () => cfg, tui));
		chat.addChild(makeCompactTool("write", { path: "w.ts", content: "1\n" }, () => cfg, tui));
		chat.addChild(makeCompactTool("write", { path: "w.ts ", content: "2\n" }, () => cfg, tui));
		transcript.prepare(undefined);

		const lines = plain(chat.render(120)).join("\n");
		assert.match(lines, /│ ✓ Listed 2 directories · \., src/, lines);
		assert.match(lines, /│ ✓ Edited 2 files · one\.ts, two\.ts \+2/, lines);
		assert.doesNotMatch(lines, /Read 3 files/, `SKILL.md under >512 prefix must not group:\n${lines}`);
		assert.match(lines, /│ ✓ Read 2 files · alpha\.ts, beta\.ts/, lines);
		assert.ok(lines.includes("Read 2 files · a.ts") || lines.includes("│ ✓ Read 2 files"), `trailing space must count as 2 files:\n${lines}`);
		assert.ok(!lines.includes("Read a.ts (2×)"), `trailing space collapsed into 1 file:\n${lines}`);
		assert.ok(!lines.includes("Wrote w.ts (2×)"), `write trailing space collapsed into 1 file:\n${lines}`);
		assert.match(lines, /│ ✓ Wrote 2 files/, lines);
		transcript.dispose();
	});
});
