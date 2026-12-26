import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AssistantMessageComponent, BashExecutionComponent, type ContextUsage, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { SlateEditor } from "../src/editor.ts";
import { SessionHeader } from "../src/header.ts";
import {
	footer,
	formatContextGauge,
	formatStatuslineBottomRow,
	formatStatuslineRows,
	formatStatuslineTopRow,
	ICON_BRANCH,
	ICON_FOLDER,
	resolveThemeAlias,
	slateTheme,
} from "../src/appearance.ts";
import slateUI from "../src/index.ts";
import { fgAnsiFor, hasBg, paintBgPreservingResets } from "../src/palette.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { type AutocompleteItem, Container, type EditorTheme, type MarkdownTheme, type TUI, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { context } from "./fixtures.ts";
import light from "../themes/slate-light.json" with { type: "json" };
import dark from "../themes/slate-dark.json" with { type: "json" };

test("theme JSON files satisfy Pi theme schema and define Slate Dark/Light tokens", () => {
	const schemaPath = new URL("../node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json", import.meta.url);
	const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
		properties: { colors: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean } };
	};
	const allowedKeys = new Set(Object.keys(schema.properties.colors.properties));
	for (const theme of [dark, light]) {
		assert.ok(["dark", "light"].includes(theme.appearance));
		assert.match(theme.name, /^slate-(dark|light)$/);
		for (const required of schema.properties.colors.required) {
			assert.ok(required in theme.colors, `${theme.name} missing ${required}`);
		}
		for (const [key, value] of Object.entries(theme.colors)) {
			assert.ok(allowedKeys.has(key), `${theme.name} unexpected key ${key}`);
			assert.match(value, /^$|#[0-9A-Fa-f]{6}$/, `${theme.name}.${key}=${value}`);
		}
	}
	assert.equal(dark.colors.text, "#E2E5E9");
	assert.equal(light.colors.text, "#1B2025");
});

test("resolveThemeAlias supports auto, dark, light, and system aliases without Grok legacy aliases", () => {
	for (const alias of ["auto", "system", "SLATE-AUTO"]) {
		assert.equal(resolveThemeAlias(alias), "auto", alias);
	}
	for (const alias of ["dark", "night", "SLATE-DARK"]) {
		assert.equal(resolveThemeAlias(alias), "dark", alias);
	}
	for (const alias of ["light", "day", "SLATE-LIGHT"]) {
		assert.equal(resolveThemeAlias(alias), "light", alias);
	}
	for (const rejected of ["groknight", "grokday", "grok-ui-night", "tokyonight", ""]) {
		assert.equal(resolveThemeAlias(rejected), undefined, rejected);
	}
});

test("palette helpers operate purely on Pi Theme tokens", () => {
	const darkTheme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	assert.equal(hasBg(darkTheme, "selectedBg"), true);
	assert.equal(hasBg(darkTheme, "customMessageBg"), false);
	assert.equal(paintBgPreservingResets(darkTheme, "customMessageBg", "plain"), "plain");
	const painted = paintBgPreservingResets(darkTheme, "selectedBg", "a\x1b[49mb");
	const selBg = darkTheme.getBgAnsi("selectedBg");
	assert.equal(painted, `${selBg}a${selBg}b\x1b[49m`);
	assert.ok(!fgAnsiFor(darkTheme, "dim").endsWith("\x1b[2m"));
});

test("formatContextGauge and formatStatuslineRows degrade cleanly from 120 down to 24 cols", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	assert.deepEqual(formatContextGauge({ tokens: 68_000, contextWindow: 200_000, percent: 34 }, "full"), {
		text: "████████ 34%",
		percentText: "34%",
		bar: { filled: 3, total: 8 },
		tone: "accent",
	});
	assert.deepEqual(formatContextGauge({ tokens: 160_000, contextWindow: 200_000, percent: 80 }, "compact"), {
		text: "████ 80%",
		percentText: "80%",
		bar: { filled: 3, total: 4 },
		tone: "warning",
	});
	assert.deepEqual(formatContextGauge({ tokens: 184_000, contextWindow: 200_000, percent: 92 }, "minimal"), {
		text: "92%",
		percentText: "92%",
		tone: "error",
	});
	assert.deepEqual(formatContextGauge({ tokens: null, contextWindow: 200_000, percent: null }, "full"), {
		text: "████████ —",
		percentText: "—",
		bar: { filled: 0, total: 8 },
		tone: "muted",
	});

	const usage: ContextUsage = { tokens: 68_000, contextWindow: 200_000, percent: 34 };
	const location = { directory: "~/Projects/pi-slate-ui", branch: "main", diff: "+42 −28" };
	const tokenStats = { input: 1200, output: 340, cacheRead: 800, cacheWrite: 0, cost: 0.012, cacheHitRate: 40 };
	for (const width of [120, 100, 80, 60, 38, 24]) {
		const [row1, row2] = formatStatuslineRows({
			location,
			model: "Orchestrator (Neon) · anthropic (high)",
			thinking: "default",
			usage,
			tokenStats,
			welcome: true,
		}, width, theme);
		assert.ok(visibleWidth(row1) <= width, `row1 overflow at ${width}: ${stripTerminalSequences(row1)}`);
		assert.ok(visibleWidth(row2) <= width, `row2 overflow at ${width}: ${stripTerminalSequences(row2)}`);
		assert.ok(!/\x1b\[4\d/.test(row2), `row2 must not paint background ANSI: ${JSON.stringify(row2)}`);

		const plain1 = stripTerminalSequences(row1);
		const plain2 = stripTerminalSequences(row2);
		assert.ok(plain2.includes("Orchestrator (Neon)"), `parenthesized model clipped at ${width}: ${plain2}`);
		if (width >= 38) {
			assert.ok(plain2.includes("34%"), `context missing at ${width}: ${plain2}`);
		}
		if (width >= 100) {
			assert.ok(plain1.includes(`${ICON_FOLDER} ~/Projects/pi-slate-ui`) && plain1.includes(`${ICON_BRANCH} main +42 −28`), plain1);
			assert.ok(plain1.includes("Pi "), plain1);
			assert.ok(plain2.includes("default") && plain2.includes("████████ 34%") && plain2.includes("In:1.2k") && plain2.includes("Out:340"), plain2);
			assert.ok(plain2.includes("R:800") && plain2.includes("CH:40%") && plain2.includes("$0.012"), plain2);
		}
		if (width === 38) {
			assert.ok(plain1.includes(`${ICON_BRANCH} main`), plain1);
		}
	}

	const boldHeading = theme.style("Orchestrator (Neon)", { fg: "mdHeading", bold: true });
	const styledRow2 = formatStatuslineBottomRow({
		location,
		model: "Orchestrator (Neon) · custom",
		modelName: "Orchestrator (Neon)",
		thinking: "default",
		usage: { tokens: 0, contextWindow: 200_000, percent: 0 },
		tokenStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
	}, 100, theme);
	assert.ok(styledRow2.includes(boldHeading), "model name must use bold mdHeading");
	assert.ok(styledRow2.includes(theme.fg("syntaxKeyword", "default")), "thinking level must use syntaxKeyword");
	assert.ok(styledRow2.includes(theme.fg("scrollbarTrack", "████████")), "0% bar uses foreground scrollbarTrack");
	assert.ok(styledRow2.includes(theme.fg("accent", "In:0")), "In counter uses accent");
	assert.ok(styledRow2.includes(theme.fg("muted", "Out:0")), "Out counter uses muted");

	const topCompact = formatStatuslineTopRow({ location, model: "m" }, 28, theme);
	assert.ok(stripTerminalSequences(topCompact).includes(`${ICON_BRANCH} main*`), topCompact);
});

test("footer renders 2-row image-style statusline at normal height and collapses to row 2 when height < 18 or completing", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const footerData = { getExtensionStatuses: () => new Map<string, string>() } as unknown as ReadonlyFooterDataProvider;
	const terminal = { rows: 40 };
	const tui = { mode: "fullscreen", terminal } as unknown as TUI;
	let completing = false;
	let cacheHitRate: number | undefined = 25;
	const f = footer(tui, theme, footerData, {
		keys: () => ({
			getKeys: () => ["ctrl+o"],
		} as unknown as KeybindingsManager),
		welcome: () => false,
		completing: () => completing,
		location: () => ({ directory: "~/repo", branch: "main", diff: "+1 −0" }),
		usage: () => ({ tokens: 10_000, contextWindow: 100_000, percent: 10 }),
		model: () => "Slate · provider",
		modelName: () => "Slate",
		thinking: () => "default",
		tokenStats: () => ({ input: 1200, output: 340, cacheRead: 500, cacheWrite: 0, cost: 0.0042, cacheHitRate }),
		syncPalette() {},
	});

	const normalRows = f.render(100);
	assert.equal(normalRows.length, 2);
	const normalPlain = normalRows.map(stripTerminalSequences);
	assert.ok(normalPlain[0].includes(`${ICON_FOLDER} ~/repo`) && normalPlain[0].includes(`${ICON_BRANCH} main +1 −0`), normalPlain[0]);
	assert.ok(normalPlain[1].includes("Slate") && normalPlain[1].includes("default") && normalPlain[1].includes("10%"), normalPlain[1]);
	assert.ok(normalPlain[1].includes("In:1.2k") && normalPlain[1].includes("Out:340") && normalPlain[1].includes("$0.0042"), normalPlain[1]);

	assert.match(normalPlain[1], /CH:25%/);
	cacheHitRate = undefined;
	const afterZeroUsage = stripTerminalSequences(f.render(100)[1]);
	assert.doesNotMatch(afterZeroUsage, /CH:/);
	assert.match(afterZeroUsage, /R:500.*\$0\.0042/);

	completing = true;
	const completingRows = f.render(100);
	assert.equal(completingRows.length, 1);
	assert.ok(stripTerminalSequences(completingRows[0]).includes("Slate"));

	completing = false;
	terminal.rows = 14;
	const compactRows = f.render(100);
	assert.equal(compactRows.length, 1);
	assert.ok(stripTerminalSequences(compactRows[0]).includes("Slate"));
});

test("regular footer skips token totals and reads no context while completing", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const statuses = new Map<string, string>();
	const data: ReadonlyFooterDataProvider = {
		getExtensionStatuses: () => statuses,
		getGitBranch: () => null,
		getAvailableProviderCount: () => 0,
		onBranchChange: () => () => {},
	};
	const tui = { mode: "regular", terminal: { rows: 40 } } as TUI;
	let completing = true;
	let usageReads = 0;
	const component = footer(tui, theme, data, {
		keys: () => undefined,
		welcome: () => false,
		completing: () => completing,
		location: () => ({ directory: "~/repo", branch: "main", diff: "" }),
		usage() {
			usageReads++;
			return { tokens: 100, contextWindow: 1000, percent: 10 };
		},
		model: () => "Slate",
		tokenStats: () => assert.fail("regular mode never displays totals"),
		syncPalette() {},
	});
	assert.deepEqual(component.render(80), []);
	statuses.set("test", "Ready");
	assert.deepEqual(component.render(80).map(stripTerminalSequences), ["Ready"]);
	assert.equal(usageReads, 0);
	completing = false;
	assert.deepEqual(component.render(80).map(stripTerminalSequences), ["Slate · ████ 10% · Ready"]);
	assert.equal(usageReads, 1);
});

test("custom third-party theme falls back cleanly to host theme tokens without leaking Slate hex colors", () => {
	const base = Object.fromEntries(Object.entries(dark.colors).map(([k, v]) => [k, v ? "#123456" : ""])) as typeof dark.colors;
	base.text = "#ABCDEF";
	base.accent = "#FEDCBA";
	base.muted = "#654321";
	base.dim = "#456789";
	base.success = "#11AA22";
	base.error = "#DD2233";
	base.toolTitle = "#EEEEEE";
	base.toolOutput = "#CCCCCC";
	base.toolPendingBg = "#232323";
	base.toolSuccessBg = "#113311";
	base.toolErrorBg = "#331111";
	base.selectedBg = "#444444";
	base.userMessageBg = "#222222";
	const custom = new Theme(base, base, "truecolor", { name: "custom-fallback", appearance: "dark" });

	const keys = {
		getKeys: () => ["up"],
		matches: () => false,
	} as unknown as KeybindingsManager;
	const doc = new Container();
	const chat = new Container();
	const headerContainer = new Container();
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 32, columns: 90 },
		children: [doc],
		requestRender() {},
		getScreenLines: () => [],
		startAnimation() {},
		stopAnimation() {},
	} as unknown as TUI;

	const header = new SessionHeader(tui, custom, {
		location: () => ({ branch: "main", directory: "~/repo", diff: "" }),
		keys: () => keys,
		model: () => "Custom · Host",
		canNavigate: () => true,
		open: () => {},
	}, true);
	headerContainer.addChild(header);
	doc.addChild(headerContainer);
	doc.addChild(new Container());
	doc.addChild(chat);

	const editorTheme: EditorTheme = {
		borderColor: (s) => custom.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s) => custom.fg("accent", s),
			selectedText: (s) => custom.fg("accent", s),
			description: (s) => custom.fg("muted", s),
			scrollInfo: (s) => custom.fg("muted", s),
			noMatch: (s) => custom.fg("muted", s),
		},
	};
	const editor = new SlateEditor(tui, editorTheme, keys, () => custom, undefined, undefined, () => false, () => {});
	editor.focused = true;
	const mdTheme: MarkdownTheme = {
		heading: (t) => custom.fg("mdHeading", t),
		link: (t) => custom.fg("mdLink", t),
		linkUrl: (t) => custom.fg("mdLinkUrl", t),
		code: (t) => custom.fg("mdCode", t),
		codeBlock: (t) => custom.fg("mdCodeBlock", t),
		codeBlockBorder: (t) => custom.fg("mdCodeBlockBorder", t),
		quote: (t) => custom.fg("mdQuote", t),
		quoteBorder: (t) => custom.fg("mdQuoteBorder", t),
		hr: (t) => custom.fg("mdHr", t),
		listBullet: (t) => custom.fg("mdListBullet", t),
		bold: (t) => `\x1b[1m${t}\x1b[22m`,
		italic: (t) => `\x1b[3m${t}\x1b[23m`,
		underline: (t) => `\x1b[4m${t}\x1b[24m`,
		strikethrough: (t) => `\x1b[9m${t}\x1b[29m`,
	};
	const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const prevTheme = (globalThis as Record<symbol, unknown>)[themeKey];
	(globalThis as Record<symbol, unknown>)[themeKey] = custom;
	const transcript = new ThinkingTranscript({ getSettings: () => ({ outputPad: 1, hideThinkingBlock: false }), appendEntry() {} } as never, tui, custom);
	try {
		const asst = new AssistantMessageComponent({
			role: "assistant",
			content: [{ type: "text", text: "# H1\n\n> quote\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```" }],
			api: "anthropic-messages",
			provider: "custom",
			model: "custom",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		}, false, mdTheme, "Thought", 1, []);
		const bashComp = new BashExecutionComponent("echo ok", tui, false, 1);
		bashComp.appendOutput("ok\n");
		bashComp.setComplete(0, false);
		chat.addChild(asst);
		chat.addChild(bashComp);
		transcript.prepare(header);

		editor.setText("!ls -la");
		const popupItems: AutocompleteItem[] = [{ value: "tree", label: "tree", description: "View tree" }];
		const menu = (editor as unknown as {
			renderCommandMenu(menu: { text: string }[], items: readonly AutocompleteItem[], width: number, kind?: "command", query?: string): { rows: { text: string }[] };
		}).renderCommandMenu([{ text: "→ tree" }], popupItems, 60, "command", "t");

		const ctx = context({ cwd: "/repo", expanded: true, outputPad: 1, args: { path: "a.ts", oldText: "a", newText: "b" } });
		const toolLines = [
			resolveToolRenderer("read", () => undefined, () => true).renderCall!({ path: "a.ts" }, custom, ctx).render(80),
			resolveToolRenderer("edit", () => undefined, () => true).renderResult!({ content: [], details: { diff: " 1 a\n-2 b\n+2 c" } }, { expanded: true, isPartial: false }, custom, ctx).render(80),
			resolveToolRenderer("write", () => undefined, () => true).renderCall!({ path: "b.ts", content: "hi\n" }, custom, context({ cwd: "/repo", expanded: false, outputPad: 1 })).render(80),
			resolveToolRenderer("bash", () => undefined, () => true).renderResult!({ content: [{ type: "text", text: "out" }], details: {} }, { expanded: true, isPartial: false }, custom, ctx).render(80),
			resolveToolRenderer("grep", () => undefined, () => true).renderCall!({ pattern: "alpha", path: "." }, custom, ctx).render(80),
		].flat();

		const footerData = { getExtensionStatuses: () => new Map<string, string>() } as unknown as ReadonlyFooterDataProvider;
		const customFooter = footer(tui, custom, footerData, {
			keys: () => keys,
			welcome: () => true,
			completing: () => false,
			location: () => ({ directory: "~/repo", branch: "main", diff: "+1 −0" }),
			usage: () => ({ tokens: 5000, contextWindow: 100_000, percent: 5 }),
			model: () => "Custom · Host",
			modelName: () => "Custom",
			thinking: () => "default",
			tokenStats: () => ({ input: 100, output: 50, cacheRead: 25, cacheWrite: 0, cost: 0.001, cacheHitRate: 20 }),
			syncPalette() {},
		});

		const allLines = [
			...header.render(90),
			...editor.render(90),
			...menu.rows.map((r) => r.text),
			...asst.render(90),
			...bashComp.render(90),
			...toolLines,
			...customFooter.render(90),
		];
		for (const line of allLines) {
			assert.ok(visibleWidth(line) <= 90, `overflow in fallback: ${JSON.stringify(stripTerminalSequences(line))}`);
			for (const slateRgb of ["226;229;233m", "104;181;245m", "84;207;154m", "250;124;123m"]) {
				assert.ok(!line.includes(slateRgb), `Slate-only RGB ${slateRgb} leaked into custom fallback theme: ${JSON.stringify(line)}`);
			}
		}
	} finally {
		transcript.dispose();
		(globalThis as Record<symbol, unknown>)[themeKey] = prevTheme;
	}
});

test("/ui-theme switches between dark, light, and system without wrapping terminal.write", async () => {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	let configuredTheme: string | undefined;

	const pi = {
		on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerToolRenderer() {},
		registerEntryRenderer() {},
		registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) {
			commands.set(name, options);
		},
		getCommands: () => [],
		getSettings: () => ({ theme: configuredTheme }),
		getThinkingLevel: () => "off",
		appendEntry() {},
	} as unknown as ExtensionAPI;

	slateUI(pi);

	assert.equal(commands.get("grok-theme"), undefined, "legacy /grok-theme must not be registered");
	const uiThemeCommand = commands.get("ui-theme");
	assert.ok(uiThemeCommand);

	const darkTheme = new Theme(dark.colors, dark.colors, "truecolor", { name: "slate-dark", appearance: "dark" });
	const lightTheme = new Theme(light.colors, light.colors, "truecolor", { name: "slate-light", appearance: "light" });
	const systemTheme = new Theme(dark.colors, dark.colors, "truecolor", { name: "system", appearance: "dark" });
	const themes = new Map<string, Theme>([
		["slate-dark", darkTheme],
		["slate-light", lightTheme],
		["system", systemTheme],
	]);

	const originalWrite = (_data: string) => {};
	const terminal = { rows: 32, columns: 90, write: originalWrite };
	const tui = {
		mode: "fullscreen",
		terminal,
		children: [new Container()],
		requestRender() {},
		getScreenLines: () => [],
		startAnimation() {},
		stopAnimation() {},
		addInputListener: () => () => {},
		onTerminalColorSchemeChange: () => () => {},
	} as unknown as TUI;

	let activeTheme = systemTheme;
	const setThemeCalls: Array<string | Theme> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	let selectResult: string | undefined;

	const editorTheme: EditorTheme = {
		borderColor: (s) => activeTheme.fg("borderMuted", s),
		selectList: {
			selectedPrefix: (s) => activeTheme.fg("accent", s),
			selectedText: (s) => activeTheme.fg("accent", s),
			description: (s) => activeTheme.fg("muted", s),
			scrollInfo: (s) => activeTheme.fg("muted", s),
			noMatch: (s) => activeTheme.fg("muted", s),
		},
	};
	const keys = { getKeys: () => [], matches: () => false } as unknown as KeybindingsManager;

	const ctx = {
		mode: "tui",
		cwd: "/tmp/slate-ui-test",
		model: undefined,
		sessionManager: { getSessionId: () => "palette-test-session", getBranch: () => [], getEntries: () => [], getEntry: () => undefined },
		getContextUsage: () => undefined,
		ui: {
			get theme() { return activeTheme; },
			getTheme: (name: string) => themes.get(name),
			setTheme(choice: string | Theme) {
				setThemeCalls.push(choice);
				if (typeof choice === "string") {
					const found = themes.get(choice);
					if (!found) return { success: false, error: `Unknown theme: ${choice}` };
					activeTheme = found;
					configuredTheme = choice;
				} else {
					activeTheme = choice;
				}
				return { success: true };
			},
			setWorkingIndicator() {},
			setWorkingMessage() {},
			setHiddenThinkingLabel() {},
			addAutocompleteProvider() {},
			onTerminalInput: () => () => {},
			setHeader() {},
			setEditorComponent(factory: (instance: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => unknown) {
				factory(tui, editorTheme, keys);
			},
			setFooter() {},
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return selectResult;
			},
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
	} as unknown as ExtensionContext;

	const emit = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) {
			await handler({ type: event, reason: "startup" } as never, ctx);
		}
	};

	try {
		await emit("session_start");
		assert.equal(activeTheme.name, "slate-dark");
		assert.equal(terminal.write, originalWrite, "terminal.write must remain untouched (inherit terminal background)");

		selectResult = "auto";
		await uiThemeCommand.handler("", ctx as never);
		assert.deepEqual(selectCalls, [{ title: "Slate UI palette", options: ["auto", "dark", "light"] }]);
		assert.equal(setThemeCalls.at(-1), "system");
		assert.equal(activeTheme.name, "system");

		await uiThemeCommand.handler("light", ctx as never);
		assert.equal(activeTheme.name, "slate-light");

		await uiThemeCommand.handler("system", ctx as never);
		assert.equal(activeTheme.name, "system");

		await uiThemeCommand.handler("dark", ctx as never);
		assert.equal(activeTheme.name, "slate-dark");

		await uiThemeCommand.handler("auto", ctx as never);
		assert.equal(activeTheme.name, "system");

		await uiThemeCommand.handler("bogus", ctx as never);
		assert.deepEqual(notifications.at(-1), {
			message: "Choose /ui-theme auto, dark, light, or system",
			level: "warning",
		});

		const setCountBeforeRestart = setThemeCalls.length;
		await emit("session_start");
		assert.equal(setThemeCalls.length, setCountBeforeRestart);
		assert.equal(activeTheme.name, "system");
	} finally {
		await emit("session_shutdown");
	}
});

test("formatStatuslineRows preserves exact width bounds across all breakpoints", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const input = {
		location: { directory: "~/Projects/very-long-workspace-folder", branch: "feature/slate-ui", diff: "+14 −3" },
		model: "Claude Opus 4 · anthropic (xhigh)",
		thinking: "xhigh",
		usage: { tokens: 12000, contextWindow: 16400, percent: 73 },
		tokenStats: { input: 4200, output: 1100, cacheRead: 1800, cacheWrite: 200, cost: 0.042, cacheHitRate: 30 },
		statuses: "MCP ready",
		welcome: true,
	};
	for (const width of [120, 100, 80, 70, 60, 38, 24]) {
		const [row1, row2] = formatStatuslineRows(input, width, theme);
		assert.ok(visibleWidth(row1) <= width, `row1 width=${width} overflow: ${stripTerminalSequences(row1)}`);
		assert.ok(visibleWidth(row2) <= width, `row2 width=${width} overflow: ${stripTerminalSequences(row2)}`);
	}
});

test("a narrow footer preserves the workspace without Git and never clips the context number", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const location = { directory: "~/Projects/非常长的工作目录名称", branch: "", diff: "" };
	const input = { location, model: "开发 👩‍💻 model long name", usage: { tokens: 99, contextWindow: 100, percent: 99 } };
	const narrow = stripTerminalSequences(formatStatuslineTopRow(input, 12, theme));
	assert.match(narrow, /非常.*…$/);
	for (const percent of [9, 75, 99, 100]) {
		input.usage.percent = percent;
		for (let width = 1; width <= 60; width++) {
			const line = formatStatuslineBottomRow(input, width, theme);
			assert.ok(visibleWidth(line) <= width);
			const plain = stripTerminalSequences(line);
			const fits = width >= visibleWidth(`开… ${percent}%`);
			assert.equal(plain.endsWith(`${percent}%`), fits, `${width} columns: ${plain}`);
			if (width >= 3) assert.ok(plain.startsWith("开"), plain);
			assert.doesNotMatch(plain, /\d+…/);
		}
	}
	const wide = stripTerminalSequences(formatStatuslineBottomRow(input, 70, theme));
	assert.equal(wide, input.model + " | ████████ 100%");
});

test("the tightest footer distinguishes a model name from a truncation marker", () => {
	const theme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
	const location = { directory: "", branch: "", diff: "" };
	const usage = { tokens: 99, contextWindow: 100, percent: 99 };
	const row = (model: string, width: number) =>
		stripTerminalSequences(formatStatuslineBottomRow({ location, model, usage }, width, theme));
	assert.equal(row("A", 5), "A 99%");
	assert.equal(row("…", 5), "… 99%");
	assert.equal(row("AB", 5), "AB");
	assert.equal(row("开", 6), "开 99%");
	assert.equal(row("👩‍💻demo", 6), "👩‍💻demo");
	assert.equal(row("👩‍💻demo", 7), "👩‍💻… 99%");
});
