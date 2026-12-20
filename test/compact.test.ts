import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, BashExecutionComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type MarkdownTheme, Spacer, stripTerminalSequences, Text, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { slateTheme } from "../src/appearance.ts";
import { DEFAULT_COMPACT_CONFIG, parseCompactConfig, resolveCompactArg, type CompactConfig } from "../src/compact.ts";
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

function makeTranscript(tui: TUI, compact: () => CompactConfig) {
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

test("compact ThinkingTranscript tightens consecutive tools, adjusts handleMouse y+1, preserves error spacing, and restores on dispose", () => {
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

		// First tool keeps leading spacer; second tool strips leading spacer when prev is non-failed tool
		assert.equal(plain(t1.render(80)).length, 2);
		assert.equal(plain(t2.render(80)).length, 1);
		// Failed tool keeps leading spacer; tool after failed tool also keeps leading spacer
		assert.equal(plain(tErr.render(80))[0], "");
		assert.equal(plain(t3.render(80))[0], "");

		// Clicking row 0 of tightened t2 must still toggle expansion via y+1 adjustment
		const handled = t2.handleMouse({ type: "click", button: "left", x: 4, y: 0, width: 80, height: 1, modifiers: {} } as never);
		assert.equal(handled?.handled, true);
		assert.equal((t2 as unknown as { expanded: boolean }).expanded, true);

		// Live toggle off via invalidateAll() restores leading blank line immediately
		cfg = { enabled: false, streamingPreview: true };
		transcript.invalidateAll();
		assert.equal(plain(t2.render(80))[0], "");

		// Live toggle back on removes leading blank line again (when not expanded)
		t2.setExpanded(false);
		cfg = { enabled: true, streamingPreview: true };
		transcript.invalidateAll();
		assert.equal(plain(t2.render(80)).length, 1);

		// dispose() restores original render & handleMouse methods cleanly
		transcript.dispose();
		assert.equal(t2.render, origRenderT2);
		assert.equal(t2.handleMouse, origMouseT2);
	} finally {
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
	}
});

test("compact mode tightens collapsed thinking spacer, work-duration entry, and user prompt preview", () => {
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
		// 3. Work duration entry strips leading Spacer in compact mode (Pi mounts custom entries as Containers)
		const workEntry = Object.assign(new Container(), {
			entry: { type: "custom", id: "w1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-slate-ui:work-duration", data: { ms: 42, aborted: false } },
			hasContent: () => true,
			outputPad: 1,
		});
		workEntry.addChild(new Spacer(1));
		workEntry.addChild(new Text("· Worked for 42ms", 0, 0));
		chat.addChild(workEntry);

		transcript.prepare(undefined);
		assistant.updateContent(msg, false);

		const compactUserRows = plain(user.render(80));
		assert.equal(compactUserRows.length, 2);
		assert.match(compactUserRows[1], /…/);

		const compactAssistantRows = plain(assistant.render(80));
		// [leading blank, ◇ Thought, Answer line] — no blank row between ◇ Thought and Answer line
		const thoughtIdx = compactAssistantRows.findIndex((l) => l.includes("◇ Thought"));
		const answerIdx = compactAssistantRows.findIndex((l) => l.includes("Answer line"));
		assert.ok(thoughtIdx >= 0 && answerIdx === thoughtIdx + 1, `expected tight thought->answer, got ${JSON.stringify(compactAssistantRows)}`);

		const compactWorkRows = plain(workEntry.render(80));
		assert.equal(compactWorkRows.length, 1);
		assert.match(compactWorkRows[0], /Worked for 42ms/);

		// Turn compact off -> default 3-line prompt preview, spacer between thought & answer, spacer before work entry
		cfg = { enabled: false, streamingPreview: true };
		transcript.invalidateAll();
		assert.equal(plain(user.render(80)).length, 3);
		const defaultAssistantRows = plain(assistant.render(80));
		const dThought = defaultAssistantRows.findIndex((l) => l.includes("◇ Thought"));
		const dAnswer = defaultAssistantRows.findIndex((l) => l.includes("Answer line"));
		assert.ok(dThought >= 0 && dAnswer === dThought + 2, `expected spacer in default mode, got ${JSON.stringify(defaultAssistantRows)}`);
		assert.equal(plain(workEntry.render(80)).length, 2);

		transcript.dispose();
	} finally {
		(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
	}
});
