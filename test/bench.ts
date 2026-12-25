import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { formatStatuslineRows, slateTheme } from "../src/appearance.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { ToolActivity } from "../src/tool-activity.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { context, testTheme } from "./fixtures.ts";

const result = resolveToolRenderer("bash", () => undefined)?.renderResult;
if (!result) throw new Error("Missing bash renderer");
const chunk = "Streaming output with 中文 and 👩‍💻 ".repeat(8192);
const preview = { expanded: false, isPartial: true };
const renderContext = context({ isPartial: true });
const component = result({ content: [{ type: "text", text: chunk }], details: {} }, preview, testTheme, renderContext);
renderContext.lastComponent = component;

function measure(label: string, samples: number, run: (index: number) => unknown): void {
	for (let index = 0; index < Math.min(samples, 2000); index++) run(index);
	const start = performance.now();
	for (let index = 0; index < samples; index++) run(index);
	const elapsed = performance.now() - start;
	console.log(`${label}: ${(elapsed * 1000 / samples).toFixed(2)} µs/op over ${samples.toLocaleString("en-US")} samples`);
}

measure("Cached preview (100 cols)", 100_000, () => component.render(100));
measure("Streaming preview update (38 cols)", 2000, (index) => {
	const text = `${chunk}progress ${index}`;
	return result({ content: [{ type: "text", text }], details: {} }, preview, testTheme, renderContext).render(38);
});

const codemode = resolveToolRenderer("codemode", () => undefined)?.renderResult;
if (!codemode) throw new Error("Missing Codemode renderer");
const liveOptions = { expanded: true, isPartial: true };
const liveContext = context(liveOptions);
const calls = Array.from({ length: 2000 }, (_value, index) => ({ name: "read", args: `{"path":"file-${index}.ts"}`, status: "ok", durationMs: 2 }));
measure("Expanded live Codemode update (100 cols)", 1200, (index) => {
	const value = { content: [], details: { calls: calls.slice(0, 800 + index) } };
	const component = codemode(value, liveOptions, testTheme, liveContext);
	liveContext.lastComponent = component;
	return component.render(100);
});

for (const count of [200, 1600]) {
	const activity = new ToolActivity();
	activity.start({ type: "tool_execution_start", toolCallId: "root", toolName: "codemode", args: {} }, true);
	const children = Array.from({ length: count }, (_, i) => ({
		toolCallId: String(i), parentToolCallId: "root", toolName: "read",
	}));
	measure(`Title lookup during a burst of ${count} unlabelled child calls`, 50, () => {
		for (const child of children) {
			activity.start({ ...child, type: "tool_execution_start", args: {} }, true);
			void activity.summary;
		}
		for (const child of children) {
			activity.end({ ...child, result: {} });
			void activity.summary;
		}
	});
}

const flatTexts = Array.from({ length: 2000 }, (_v, index) => {
	const s = `${chunk}progress ${index}`;
	s.charCodeAt(0);
	return s;
});
measure("Streaming preview update - flat string (38 cols)", 2000, (index) => {
	return result({ content: [{ type: "text", text: flatTexts[index] }], details: {} }, preview, testTheme, renderContext).render(38);
});

const compactResult = resolveToolRenderer("bash", () => undefined, () => true, undefined, () => ({ enabled: true, streamingPreview: true }))?.renderResult;
if (!compactResult) throw new Error("Missing compact bash renderer");
const compactContext = context({ isPartial: true });
measure("Compact streaming preview update - flat string (38 cols)", 2000, (index) => {
	const comp = compactResult({ content: [{ type: "text", text: flatTexts[index] }], details: {} }, preview, testTheme, compactContext);
	compactContext.lastComponent = comp;
	return comp.render(38);
});

const darkTheme = slateTheme({ appearance: "dark", getColorMode: () => "truecolor" });
measure("Statusline telemetry shrink (60 cols)", 20_000, (index) =>
	formatStatuslineRows({
		location: { directory: "~/Projects/pi-slate-ui", branch: "main", diff: `+${index % 9} −1` },
		model: "Claude Opus · anthropic (high)",
		thinking: "high",
		usage: { tokens: 8000 + (index % 500), contextWindow: 16400, percent: 50 },
		tokenStats: { input: 1200 + (index % 100), output: 340, cacheRead: 600, cacheWrite: 0, cost: 0.015, cacheHitRate: 33 },
	}, 60, darkTheme),
);

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const prevTheme = (globalThis as Record<symbol, unknown>)[THEME_KEY];
(globalThis as Record<symbol, unknown>)[THEME_KEY] = darkTheme;
try {
	const header = new Container();
	const top = new Container();
	top.addChild(header);
	const chat = new Container();
	const doc = new Container();
	doc.children = [top, new Container(), chat];
	const compact = { enabled: false, streamingPreview: true };
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 100, write() {} },
		children: [doc],
		requestRender() {},
		getScreenLines: () => [],
	} as unknown as TUI;
	const transcript = new ThinkingTranscript({
		getCommands: () => [],
		getSettings: () => ({ hideThinkingBlock: false, outputPad: 1 }),
		appendEntry() {},
	} as never, tui, darkTheme, undefined, undefined, undefined, undefined, () => compact);
	const mdTheme = {
		heading: (s: string) => s, link: (s: string) => s, linkUrl: (s: string) => s,
		code: (s: string) => s, codeBlock: (s: string) => s, codeBlockBorder: (s: string) => s,
		quote: (s: string) => s, quoteBorder: (s: string) => s, hr: () => "---", listBullet: (s: string) => s,
		bold: (s: string) => s, italic: (s: string) => s, strikethrough: (s: string) => s, underline: (s: string) => s,
	} as MarkdownTheme;
	const msgComp = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
	chat.addChild(msgComp);
	transcript.prepare(header);
	const thinkingMsg: AssistantMessage = {
		role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "thinking", thinking: "Line 1 reasoning\n\nLine 2 reasoning\n\nLine 3 reasoning" }],
	};
	transcript.timings.updateMessage(thinkingMsg, { type: "thinking_start", contentIndex: 0, partial: thinkingMsg });
	msgComp.updateContent(thinkingMsg, true);
	if (!msgComp.render(100).some(row => row.includes("Thinking…"))) throw new Error("Missing Slate thinking block");
	measure("Live thinking cached redraw (100 cols)", 20_000, () => msgComp.render(100));
	compact.enabled = true;
	compact.streamingPreview = false;
	const reasoning = "Check **wrapping** and `state` with 中文字符. ".repeat(100);
	measure("Compact thinking update with hidden preview (100 cols)", 200, index => {
		thinkingMsg.content = [{ type: "thinking", thinking: reasoning + index }];
		transcript.timings.updateMessage(thinkingMsg, { type: "thinking_delta", contentIndex: 0, delta: String(index), partial: thinkingMsg });
		msgComp.updateContent(thinkingMsg, true);
		return msgComp.render(100);
	});

	chat.clear();
	compact.streamingPreview = true;
	const addTool = (name: string, args: Record<string, string>) => {
		const renderer = resolveToolRenderer(name, () => undefined, () => true, undefined, () => compact);
		const tool = new ToolExecutionComponent(
			name, `tc-${chat.children.length}`, args, { outputPad: 1 },
			{ name, label: name, description: name, parameters: {}, execute: async () => ({ content: [], details: {} }), ...renderer } as never,
			tui, "/repo",
		);
		chat.addChild(tool);
		return tool;
	};
	for (let i = 0; i < 400; i++) {
		const tool = addTool("codemode", { code: `return ${i}` });
		tool.updateResult({ content: [
			{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
			{ type: "text", text: String(i).padEnd(20_000, "x") },
		], details: {}, isError: false });
	}
	const streaming = addTool("bash", { command: "build" });
	transcript.prepare(header);
	if (!chat.render(100).some(row => row.includes("Ran 400 Code Mode scripts"))) throw new Error("Missing compact Code Mode group");
	measure("Compact regroup on streaming update (400 Code Mode outputs × 20k chars, 100 cols)", 50, index => {
		streaming.updateResult({ content: [{ type: "text", text: `progress ${index}` }], details: {}, isError: false }, true);
		return chat.render(100);
	});
	transcript.dispose();

	for (const count of [100, 200, 400, 800]) {
		const longChat = new Container();
		const longCfg = { enabled: true, streamingPreview: true };
		const longTui = {
			mode: "fullscreen",
			terminal: { rows: 40, columns: 100, write() {} },
			children: [new Container(), longChat],
			requestRender() {},
			getScreenLines: () => [],
		} as unknown as TUI;
		const longTranscript = new ThinkingTranscript({
			getCommands: () => [],
			getSettings: () => ({ hideThinkingBlock: false, outputPad: 1 }),
			appendEntry() {},
		} as never, longTui, darkTheme, undefined, undefined, undefined, undefined, () => longCfg);
		(longTranscript as unknown as { chat: Container }).chat = longChat;
		const renderer = resolveToolRenderer("read", () => undefined, () => true, undefined, () => longCfg);
		for (let i = 0; i < count; i++) {
			const asst = new AssistantMessageComponent(undefined, false, mdTheme, "Thought", 1, []);
			asst.updateContent({
				role: "assistant", api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 1,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				content: [{ type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: `src/f${i}.ts` } }],
			}, false);
			longChat.addChild(asst);
			const tool = new ToolExecutionComponent(
				"read", `tc-${i}`, { path: `src/f${i}.ts` }, { outputPad: 1 },
				{ name: "read", label: "read", description: "read", parameters: {}, execute: async () => ({ content: [], details: {} }), ...renderer } as never,
				longTui, "/repo",
			);
			tool.updateResult({ content: [{ type: "text", text: "ok" }], details: {}, isError: false }, false);
			longChat.addChild(tool);
		}
		longTranscript.prepare(undefined);
		for (let w = 0; w < 3; w++) longChat.render(100);
		const samples: number[] = [];
		for (let s = 0; s < 7; s++) {
			const t0 = performance.now();
			longChat.render(100);
			samples.push(performance.now() - t0);
		}
		samples.sort((a, b) => a - b);
		console.log(`Compact long-session cached redraw (${count} calls, 100 cols): ${samples[3].toFixed(2)} ms (median of 7)`);
		longTranscript.dispose();
	}
} finally {
	(globalThis as Record<symbol, unknown>)[THEME_KEY] = prevTheme;
}
