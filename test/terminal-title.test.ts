import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hyperlink, visibleWidth } from "@earendil-works/pi-tui";
import { createTerminalTitle, readAppTitle } from "../src/terminal-title.ts";
import { ToolActivity } from "../src/tool-activity.ts";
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

function fixture(t: TestContext, prefix = "π") {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	t.mock.method(performance, "now", () => Date.now());
	const writes: string[] = [];
	let name: string | undefined;
	const original = (text: string) => { writes.push(text); };
	const terminal = { setTitle: original };
	const title = createTerminalTitle({
		ui: { setTitle: (text: string) => terminal.setTitle(text) },
		sessionManager: { getSessionName: () => name, getCwd: () => "/tmp/project" },
	} as unknown as ExtensionContext, prefix);
	const activity = new ToolActivity();
	const sync = () => title.update(activity);
	function start(id: string, toolName: string, summary?: string, parentToolCallId?: string) {
		activity.start({ type: "tool_execution_start", toolCallId: id, toolName, args: { summary }, parentToolCallId }, true);
		sync();
	}
	function end(id: string, toolName: string, parentToolCallId?: string) {
		if (activity.end({ toolCallId: id, toolName, parentToolCallId, result: {} })) sync();
	}
	return {
		title, activity, start, end, sync, writes, terminal, original,
		tick: (ms: number) => t.mock.timers.tick(ms),
		rename(value: string, notify = true) {
			name = value;
			terminal.setTitle(`${prefix} - ${value} - project`);
			if (notify) title.onSessionInfoChanged();
		},
	};
}

test("titles stay single-line, control-free, and within 80 cells after truncation", (t) => {
	const { start, writes } = fixture(t);
	start("a", "plugin", "\x1b[31m检查\x1b[0m\r\n\x1b]0;secret\x07API\u2028\u202e" + "🔧界".repeat(50));
	assert.match(writes[0], /^检查 API (?:🔧界)*🔧?…$/u);
	assert.ok(visibleWidth(writes[0]) <= 80);
});

test("hidden and credential-bearing summaries fall back to a safe action or readable sibling", (t) => {
	const { start, end, writes, tick } = fixture(t);
	for (const summary of [
		"API_KEY=private", "Send Bearer private", "Visit https://user:private@example.org",
		"Login --password private", "Query --api-key private", "\u200b", "\u200c\u200d\u2060", "\u200b \u200b",
	]) {
		start("a", "bash", summary);
		tick(100);
		end("a", "bash");
	}
	start("a", "bash", "\u200b");
	start("b", "read", "🧑‍💻 Read docs");
	assert.deepEqual(writes, ["Running shell", "🧑‍💻 Read docs"]);
});

test("parallel churn cannot postpone a long-running tool's title beyond the first window", (t) => {
	const { start, end, writes, tick } = fixture(t);
	start("long", "bash");
	tick(40);
	start("a", "read");
	tick(40);
	start("b", "read");
	tick(19);
	assert.deepEqual(writes, []);
	tick(1);
	assert.deepEqual(writes, ["Running 3 tools"]);
	end("b", "read");
	tick(40);
	end("a", "read");
	tick(60);
	assert.deepEqual(writes, ["Running 3 tools", "Running shell"]);
});

test("an active tool breaks the summary hold even while the fallback keeps changing", (t) => {
	const { title, start, end, writes, tick } = fixture(t);
	start("a", "edit", "Build");
	end("a", "edit");
	tick(40);
	start("long", "bash");
	tick(40);
	start("b", "read");
	tick(20);
	assert.deepEqual(writes, ["Build", "Running 2 tools"]);
	title.restore();
	tick(500);
	assert.deepEqual(writes, ["Build", "Running 2 tools", "π - project"]);
});

test("an explicit Working summary keeps the original deadline of an idle Working request", (t) => {
	const { start, end, writes, tick } = fixture(t);
	start("a", "edit", "Build");
	end("a", "edit");
	tick(40);
	start("b", "bash", "Working");
	tick(59);
	assert.deepEqual(writes, ["Build"]);
	tick(1);
	assert.deepEqual(writes, ["Build", "Working"]);
	tick(500);
	assert.deepEqual(writes, ["Build", "Working"]);
});

test("a matching active fallback replaces a held summary immediately after the deadline", (t) => {
	const { title, start, end, writes, tick } = fixture(t);
	start("a", "edit", "Build");
	end("a", "edit");
	tick(200);
	title.update({ phase: "Working", summary: undefined });
	assert.deepEqual(writes, ["Build", "Working"]);
});

test("an idle Working request regains the summary hold when the matching tool finishes", (t) => {
	const { start, end, writes, tick } = fixture(t);
	start("a", "edit", "Build");
	start("b", "bash", "Working");
	end("a", "edit");
	tick(40);
	end("b", "bash");
	tick(459);
	assert.deepEqual(writes, ["Build"]);
	tick(1);
	assert.deepEqual(writes, ["Build", "Working"]);
});

test("promoting a visible phase to a same-text summary gets a fresh hold without rewriting", (t) => {
	const { start, end, writes, tick } = fixture(t);
	start("a", "read");
	tick(110);
	end("a", "read");
	start("b", "bash", "Reading");
	end("b", "bash");
	tick(499);
	assert.deepEqual(writes, ["Reading"]);
	tick(1);
	assert.deepEqual(writes, ["Reading", "Working"]);
});

test("demoting a visible summary to a same-text phase releases its hold", (t) => {
	const { start, end, writes, tick } = fixture(t);
	start("a", "bash", "Reading");
	start("b", "read");
	end("a", "bash");
	end("b", "read");
	tick(100);
	assert.deepEqual(writes, ["Reading", "Working"]);
});

test("parallel siblings keep the oldest active summary and skip superseded updates", (t) => {
	const { title, start, end, writes, tick } = fixture(t);
	start("a", "read");
	start("b", "bash", "Build");
	start("c", "bash", "Test");
	end("a", "read");
	tick(200);
	assert.deepEqual(writes, ["Build"]);
	end("b", "bash");
	assert.deepEqual(writes, ["Build", "Test"]);
	tick(99);
	start("d", "edit", "Stale");
	end("c", "bash");
	end("d", "edit");
	tick(120);
	assert.deepEqual(writes, ["Build", "Test"]);
	title.restore();
	title.restore();
	tick(1000);
	assert.deepEqual(writes, ["Build", "Test", "π - project"]);
});

for (const [id, first, remaining] of [["", "Short", "Long"], ["shared", "Long", "Short"]]) {
	test(`parallel calls sharing ID "${id}" retain ${remaining} after ${first} finishes`, (t) => {
		const { start, end, activity, writes, tick } = fixture(t);
		start(id, "bash", "Long");
		start(id, "bash", "Short");
		assert.equal(activity.phase, "Running 2 tools");
		activity.result({ toolCallId: id, toolName: "bash", input: { summary: first }, content: [] });
		end(id, "bash");
		tick(600);
		assert.equal(activity.phase, "Running shell");
		assert.equal(writes.at(-1), remaining);
		end(id, "bash");
		assert.equal(activity.phase, undefined);
	});
}

test("the last of three duplicate IDs can finish before an identical first summary", (t) => {
	const { start, activity } = fixture(t);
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
	const { start, activity } = fixture(t);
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
	const { start, end, activity } = fixture(t);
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
	const { start, end, writes, tick, activity } = fixture(t);
	start("parent", "codemode", "Build");
	start("child", "bash", "Run checks", "parent");
	tick(200);
	assert.deepEqual(writes, ["Build"]);
	end("parent", "codemode");
	start("late", "bash", "Stale", "child");
	assert.equal(activity.summary, undefined);
	tick(600);
	assert.deepEqual(writes, ["Build", "Working"]);
});

test("a grandchild ending after its parent cannot mask the next nested summary", (t) => {
	const { start, end, writes, tick, activity } = fixture(t);
	start("root", "codemode");
	start("child", "plugin", undefined, "root");
	start("grandchild", "bash", "Old", "child");
	end("child", "plugin", "root");
	tick(200);
	end("grandchild", "bash", "child");
	start("next", "bash", "New", "root");
	assert.equal(activity.phase, "Running Code Mode");
	assert.deepEqual(writes, ["Old", "New"]);
});

test("a large burst of unlabelled children keeps the first readable summary until cleanup", (t) => {
	const { start, end, writes, tick, activity } = fixture(t);
	start("root", "codemode");
	for (let i = 0; i < 1600; i++) start(String(i), "read", undefined, "root");
	start("a", "bash", "First", "root");
	start("b", "bash", "Second", "root");
	tick(200);
	end("a", "bash", "root");
	assert.deepEqual(writes, ["First", "Second"]);
	end("root", "codemode");
	assert.equal(activity.summary, undefined);
	assert.equal(activity.end({ toolCallId: "100", toolName: "read", parentToolCallId: "root", result: {} }), false);
});

test("startup title resets keep the active step and release the terminal after settlement", (t) => {
	const { title, start, writes, terminal, original } = fixture(t);
	title.guardTerminal(terminal);
	title.guardTerminal(terminal);
	start("a", "read", "Check");
	terminal.setTitle("π - project");
	terminal.setTitle("Another extension");
	title.restore();
	assert.equal(terminal.setTitle, original);
	assert.deepEqual(writes, ["Check", "Check", "Another extension", "π - project"]);
});

test("custom Pi distributions guard and restore their own native title, with and without a session name", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "slate-app-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(readAppTitle(dir), "π");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ piConfig: { name: "custom-pi" } }));
	const prefix = readAppTitle(dir);
	assert.equal(prefix, "custom-pi");
	const { title, start, terminal, writes, rename } = fixture(t, prefix);
	title.guardTerminal(terminal);
	start("a", "bash", "Build");
	terminal.setTitle("custom-pi - project");
	rename("Named");
	assert.deepEqual(writes, ["Build", "Build", "Build"]);
	title.restore();
	assert.equal(writes.at(-1), "custom-pi - Named - project");
});

test("a rename in a gap does not invalidate the same summary on the next tool", (t) => {
	const { title, start, end, writes, tick, rename, terminal } = fixture(t);
	title.guardTerminal(terminal);
	start("a", "read", "Check");
	tick(200);
	end("a", "read");
	rename("Renamed");
	assert.deepEqual(writes, ["Check", "Check"]);
	start("b", "read", "Check");
	tick(600);
	assert.deepEqual(writes, ["Check", "Check"]);
	title.restore();
	assert.equal(writes.at(-1), "π - Renamed - project");
});

test("replacing a terminal or settling before the first write removes the guard", (t) => {
	const { title, sync, terminal, original, writes, tick } = fixture(t);
	const next = { setTitle: original };
	title.guardTerminal(terminal);
	sync();
	title.guardTerminal(next);
	assert.equal(terminal.setTitle, original);
	assert.notEqual(next.setTitle, original);
	title.restore();
	tick(500);
	assert.equal(next.setTitle, original);
	assert.deepEqual(writes, []);
});

test("a delayed rename during a summary hold cannot prevent restoration", (t) => {
	const { title, start, end, writes, tick, rename } = fixture(t);
	rename("New name", false);
	start("a", "edit", "Build");
	end("a", "edit");
	tick(80);
	title.onSessionInfoChanged();
	title.restore();
	tick(600);
	assert.equal(writes.at(-1), "π - New name - project");
});

test("brief summaries survive tool gaps, settlement cancels pending writes, and renames survive restoration", (t) => {
	const { title, sync, start, end, writes, tick, rename } = fixture(t);
	sync();
	title.restore();
	tick(1000);
	assert.deepEqual(writes, []);
	start("a", "bash", "Check");
	end("a", "bash");
	tick(499);
	assert.deepEqual(writes, ["Check"]);
	tick(1);
	assert.deepEqual(writes, ["Check", "Working"]);
	rename("Renamed");
	title.restore();
	assert.deepEqual(writes.slice(-2), ["Working", "π - Renamed - project"]);
});
