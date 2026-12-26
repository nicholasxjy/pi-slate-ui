// Fixed mixed workload. Measure rendering independently of PTY scheduling and fixture setup.
import assert from "node:assert/strict";
import { AssistantMessageComponent, getMarkdownTheme, getSelectListTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, getKeybindings, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { SlateEditor } from "../src/editor.ts";
import { ThinkingTranscript } from "../src/thinking.ts";
import { resolveToolRenderer } from "../src/tools.ts";
import { testTheme } from "./fixtures.ts";

const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
const globals = globalThis as Record<symbol, unknown>;
const previous = globals[themeKey];
globals[themeKey] = testTheme;

function replay(count: number, enabled: boolean) {
	const config = { enabled, streamingPreview: enabled };
	const header = new Container();
	const top = new Container();
	top.addChild(header);
	const chat = new Container();
	const doc = new Container();
	doc.children = [top, new Container(), chat];
	const tui = {
		mode: "fullscreen", terminal: { rows: 40, columns: 100, write() {} },
		children: [doc], requestRender() {}, getScreenLines: () => [],
	} as unknown as TUI;
	const editor = new SlateEditor(tui, { borderColor: s => s, selectList: getSelectListTheme() },
		getKeybindings() as never, () => testTheme);
	editor.focused = true;
	const transcript = new ThinkingTranscript({
		getCommands: () => [], getSettings: () => ({ hideThinkingBlock: false, outputPad: 1 }),
	} as never, tui, testTheme, undefined, undefined, undefined, undefined, () => config);
	function add(name: string, args: Record<string, string>) {
		const id = String(chat.children.length);
		const assistant = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "Thought", 1, []);
		assistant.updateContent({
			role: "assistant", stopReason: "toolUse", timestamp: 1,
			content: [{ type: "toolCall", id, name, arguments: args }],
		} as never, false);
		chat.addChild(assistant);
		const renderer = resolveToolRenderer(name, () => undefined, () => true, undefined, () => config);
		const tool = new ToolExecutionComponent(name, id, args, { outputPad: 1 },
			{ name, label: name, ...renderer } as never, tui, "/repo");
		chat.addChild(tool);
		return tool;
	}
	for (let i = 0; i < count; i++) {
		add("read", { path: `src/file-${i}.ts` }).updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	}
	const live = add("bash", { command: "build" });
	transcript.prepare(header);
	const output = "build 中文 👩‍💻\n".repeat(200);
	const draft = "review the updated terminal layout please".slice(0, 40);
	function run() {
		editor.setText("");
		for (let i = 0; i < 120; i++) {
			if (i < draft.length) editor.handleInput(draft[i]);
			else if (i < 100) live.updateResult({
				content: [{ type: "text", text: output + "progress " + i }], isError: false,
			}, true);
			transcript.prepare(header);
			chat.render(100);
			editor.render(100);
		}
	}
	for (let i = 0; i < 4; i++) run();
	const times: number[] = [];
	for (let i = 0; i < 9; i++) {
		const start = performance.now();
		run();
		times.push(performance.now() - start);
	}
	const lines = stripTerminalSequences(chat.render(100).join("\n"));
	if (enabled) assert.ok(lines.includes(`Read ${count} files`));
	else assert.equal(lines.match(/file-\d+\.ts/g)?.length, count);
	assert.ok(lines.includes("progress 99"));
	assert.equal(editor.getText(), draft);
	transcript.dispose();
	const median = times.sort((a, b) => a - b)[4];
	console.log(`${enabled ? "Compact" : "Default"} ${count}: ${median.toFixed(3)} ms / 120 frames`);
	return median;
}

try {
	let total = 0;
	for (const count of [100, 400]) {
		for (const enabled of [false, true]) total += replay(count, enabled);
	}
	console.log(`Mixed session: ${total.toFixed(3)} ms / 480 frames (sum of medians)`);
} finally {
	globals[themeKey] = previous;
}
