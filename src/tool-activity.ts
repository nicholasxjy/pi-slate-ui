import type { ToolCallEvent, ToolExecutionEndEvent, ToolExecutionStartEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { singleLine, toolStepSummary } from "./tools.ts";

const CREDENTIAL = /(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]|\bBearer\s+\S|:\/\/[^\s/]+:[^\s/]+@/i;
const CREDENTIAL_FLAG = /--[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization)\s+\S/i;
const THINKING_URL = /[a-z][a-z0-9+.-]*:\/\//i;
const THINKING_EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const THINKING_ASSIGN = /\b[A-Za-z_][A-Za-z0-9_]{2,}=/;
const THINKING_WIN_DRIVE = /[A-Za-z]:[\\/]/;
const THINKING_UNC = /\\\\[\p{L}\p{N}._-]/u;
const THINKING_BACKSLASH_PATH = /[\p{L}\p{N}._-]*\\[\p{L}\p{N}._-]+/u;
const THINKING_SLASH_PATH = /(?:^|[^A-Za-z0-9])(?:~\/|\.\.?\/|\/[\p{L}\p{N}._-]+)|[\p{L}\p{N}._-]+\/[\p{L}\p{N}._/-]+/u;
const THINKING_CLI_FLAG = /(?:^|[^\p{L}\p{N}_-]|[^\x00-\x7F])--[A-Za-z0-9][\w-]*/u;
const THINKING_TOKEN_SPLIT = /[^\p{L}\p{N}._-]+/u;
const THINKING_DOTFILE_TOKEN = /^\.+[A-Za-z][\w-]{1,31}(?:\.[A-Za-z0-9][\w-]{0,31})*$/;
const THINKING_FILENAME_TOKEN = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[A-Za-z][A-Za-z0-9]{0,15}$/u;
const THINKING_CJK_DOTFILE = /(?:^|[^\x00-\x7F])\.[A-Za-z][\w-]{1,31}(?:\.[A-Za-z0-9][\w-]{0,31})*(?=$|[^\x00-\x7F])/u;
const THINKING_CJK_FILENAME = /(?:^|[^\x00-\x7F])[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[A-Za-z][A-Za-z0-9]{0,15}(?=$|[^\x00-\x7F])/u;
const SHELL_SUMMARY_LINE = /^[ \t]*#[ \t]*Summary:[ \t]*[^\r\n]+\r?\n/i;
const CODEMODE_SUMMARY_LINE = /^(?:\/\/ @options:[^\n]*\n)?[ \t]*\/\/[ \t]*Summary:[ \t]*[^\r\n]+\r?\n/i;
const SHELL_TOOLS = new Set(["bash", "powershell", "bg_run"]);
const MAX_HEADING_LINE_LEN = 256;

function hasPrivateThinkingContent(plain: string): boolean {
	if (
		THINKING_URL.test(plain)
		|| THINKING_EMAIL.test(plain)
		|| THINKING_ASSIGN.test(plain)
		|| THINKING_WIN_DRIVE.test(plain)
		|| THINKING_UNC.test(plain)
		|| THINKING_BACKSLASH_PATH.test(plain)
		|| THINKING_SLASH_PATH.test(plain)
		|| THINKING_CLI_FLAG.test(plain)
	) {
		return true;
	}
	for (const raw of plain.split(THINKING_TOKEN_SPLIT)) {
		const token = raw.replace(/^-+|-+$/g, "").replace(/^\.{3,}/, "").replace(/\.+$/, "");
		if (!token || !token.includes(".")) continue;
		if (
			THINKING_DOTFILE_TOKEN.test(token)
			|| THINKING_FILENAME_TOKEN.test(token)
			|| THINKING_CJK_DOTFILE.test(token)
			|| THINKING_CJK_FILENAME.test(token)
		) {
			return true;
		}
	}
	return false;
}

function normalizeTitlePlain(text: string): string {
	if (!text) return "";
	const plain = text.replace(/\p{Bidi_Control}/gu, "").replace(/\s+/gu, " ").trim();
	if (!plain || CREDENTIAL.test(plain) || CREDENTIAL_FLAG.test(plain) || visibleWidth(plain.replace(/\s/g, "")) === 0) return "";
	return plain;
}

export function titleText(text: string): string {
	const plain = normalizeTitlePlain(text);
	if (!plain) return "";
	// Even plain text can acquire SGR resets when pi-tui truncates it.
	return stripTerminalSequences(truncateToWidth(plain, 80, "…"));
}

function parseStandaloneBoldHeadingLine(line: string): string {
	const trimmed = line.replace(/\r$/, "").replace(/^[ \t]+|[ \t]+$/g, "");
	if (trimmed.length < 6 || trimmed.length > 200 || !trimmed.startsWith("**") || !trimmed.endsWith("**")) return "";
	const inner = trimmed.slice(2, -2);
	if (inner.includes("*")) return "";
	const plain = normalizeTitlePlain(inner);
	if (!plain || visibleWidth(plain) < 3 || hasPrivateThinkingContent(plain)) return "";
	return stripTerminalSequences(truncateToWidth(plain, 80, "…"));
}

export function extractThinkingHeading(text: string, complete = true): string {
	if (!text) return "";
	let end = complete ? text.length : text.lastIndexOf("\n");
	while (end > 0) {
		const prevNl = text.lastIndexOf("\n", end - 1);
		const start = prevNl + 1;
		const lineLen = end - start;
		if (lineLen >= 6 && lineLen <= MAX_HEADING_LINE_LEN) {
			const heading = parseStandaloneBoldHeadingLine(text.slice(start, end));
			if (heading) return heading;
		}
		if (prevNl < 0) break;
		end = prevNl;
	}
	return "";
}

interface ThinkingBlockCursor {
	lineStart: number;
	scanned: number;
	skipUntilNewline: boolean;
	hasHidden: boolean;
}

export class ThinkingHeadingScanner {
	private readonly blocks = new Map<number, ThinkingBlockCursor>();

	private cursor(contentIndex: number): ThinkingBlockCursor {
		let state = this.blocks.get(contentIndex);
		if (!state) {
			state = { lineStart: 0, scanned: 0, skipUntilNewline: false, hasHidden: false };
			this.blocks.set(contentIndex, state);
		}
		return state;
	}

	private skipCursor(state: ThinkingBlockCursor, text: string, complete: boolean): void {
		if (!text.length) {
			state.lineStart = 0;
			state.scanned = 0;
			state.skipUntilNewline = complete && state.hasHidden;
			return;
		}
		const endsWithNewline = text.charCodeAt(text.length - 1) === 10;
		state.scanned = text.length;
		if (endsWithNewline) {
			state.lineStart = text.length;
			state.skipUntilNewline = false;
		} else {
			state.skipUntilNewline = true;
			if (complete) state.lineStart = text.length;
		}
	}

	push(contentIndex: number, text: string, complete: boolean): string {
		const state = this.cursor(contentIndex);
		if (text.length < state.scanned) {
			if (state.hasHidden) {
				// Never rescan a block that already saw hidden content when text shrinks
				// (e.g., openai-responses-shared.js assigning the final summary on thinking_end).
				this.skipCursor(state, text, complete);
				return "";
			}
			state.lineStart = 0;
			state.scanned = 0;
			state.skipUntilNewline = false;
		}
		let latest = "";
		let searchFrom = state.scanned;
		while (searchFrom < text.length) {
			const nl = text.indexOf("\n", searchFrom);
			if (nl < 0) break;
			if (state.skipUntilNewline) {
				state.skipUntilNewline = false;
			} else {
				const lineLen = nl - state.lineStart;
				if (lineLen >= 6 && lineLen <= MAX_HEADING_LINE_LEN) {
					const heading = parseStandaloneBoldHeadingLine(text.slice(state.lineStart, nl));
					if (heading) latest = heading;
				}
			}
			state.lineStart = nl + 1;
			searchFrom = state.lineStart;
		}
		state.scanned = text.length;
		if (complete && state.lineStart < text.length) {
			if (!state.skipUntilNewline) {
				const lineLen = text.length - state.lineStart;
				if (lineLen >= 6 && lineLen <= MAX_HEADING_LINE_LEN) {
					const heading = parseStandaloneBoldHeadingLine(text.slice(state.lineStart));
					if (heading) latest = heading;
				}
			}
			state.lineStart = text.length;
		}
		return latest;
	}

	skip(contentIndex: number, text: string, complete = false): void {
		const state = this.cursor(contentIndex);
		state.hasHidden = true;
		this.skipCursor(state, text, complete);
	}

	reset(): void {
		this.blocks.clear();
	}
}

export function extractStreamingToolSummary(toolName: string, args: unknown, complete: boolean): string {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	if (complete) return titleText(toolStepSummary(toolName, args));
	const record = args as Record<string, unknown>;
	// Wait for toolcall_end whenever an explicit description/summary key is present,
	// because parsed streaming objects cannot prove a string field is closed.
	if ("description" in record || "summary" in record) return "";
	if (SHELL_TOOLS.has(toolName) && typeof record.command === "string" && SHELL_SUMMARY_LINE.test(record.command)) {
		return titleText(toolStepSummary(toolName, { command: record.command }));
	}
	if (toolName === "codemode" && typeof record.code === "string" && CODEMODE_SUMMARY_LINE.test(record.code)) {
		return titleText(toolStepSummary("codemode", { code: record.code }));
	}
	return "";
}

export function toolGroupLabel(name: string): string | undefined {
	switch (name) {
		case "read":
		case "grep":
		case "search":
		case "find":
		case "glob":
		case "ls": return "Exploring code";
		case "edit":
		case "write": return "Editing files";
		case "bash":
		case "powershell":
		case "bg_run": return "Running shell";
		case "codemode": return "Running Code Mode";
		default: return undefined;
	}
}

function toolPhaseLabel(name: string): string {
	switch (name) {
		case "read": return "Reading";
		case "edit": return "Editing";
		case "write": return "Writing";
		case "grep":
		case "search":
		case "find":
		case "glob":
		case "ls": return "Searching";
		case "bash":
		case "powershell":
		case "bg_run": return "Running shell";
		case "codemode": return "Running Code Mode";
		default: return `Running ${singleLine(name)}`;
	}
}

interface Call {
	name: string;
	children?: Set<string>;
	input?: WeakRef<object>;
	output?: WeakRef<object>;
}

// Only top-level calls count toward the editor activity. Index readable summaries
// separately so a burst of unlabelled children never rescans the preceding calls.
export class ToolActivity {
	private readonly calls = new Map<string, Call[]>();
	private readonly summaries = new Map<Call, string>();
	private readonly owners = new Map<string, Call>();
	private readonly nested = new Map<string, string>();
	private count = 0;
	private lastGroup: string | undefined;

	get phase(): string | undefined {
		if (this.count > 1) return `Running ${this.count} tools`;
		const call = this.calls.values().next().value?.[0];
		return call && toolPhaseLabel(call.name);
	}

	get summary(): string | undefined {
		return this.summaries.values().next().value ?? this.nested.values().next().value;
	}

	get group(): string | undefined {
		return this.lastGroup;
	}

	start(event: ToolExecutionStartEvent, titles: boolean): void {
		const { toolCallId: id, toolName: name, parentToolCallId: parent } = event;
		const summary = titles ? titleText(toolStepSummary(name, event.args)) : "";
		if (parent !== undefined) {
			if (!titles) return;
			const root = this.calls.get(parent)?.[0] ?? this.owners.get(parent);
			if (!root) return;
			root.children ??= new Set();
			root.children.add(id);
			this.owners.set(id, root);
			if (summary) this.nested.set(id, summary);
			return;
		}
		const call = { name };
		const group = this.calls.get(id);
		if (group) group.push(call);
		else this.calls.set(id, [call]);
		this.count++;
		const groupLabel = toolGroupLabel(name);
		if (groupLabel) this.lastGroup = groupLabel;
		if (summary) this.summaries.set(call, summary);
	}

	// Pi prepares calls in start order, then runs them in parallel. Keep only
	// weak references to correlate duplicate IDs without retaining tool data.
	prepare(event: Pick<ToolCallEvent, "toolCallId" | "parentToolCallId" | "toolName" | "input">): void {
		if (event.parentToolCallId !== undefined) return;
		const call = this.calls.get(event.toolCallId)?.at(-1);
		if (call?.name === event.toolName && event.input && typeof event.input === "object") {
			call.input = new WeakRef(event.input);
		}
	}

	result(event: Pick<ToolResultEvent, "toolCallId" | "parentToolCallId" | "toolName" | "input" | "content">): void {
		if (event.parentToolCallId !== undefined) return;
		const group = this.calls.get(event.toolCallId);
		if (!group || group.length < 2) return;
		let match = group.find(call => !call.output && call.name === event.toolName && call.input?.deref() === event.input);
		// Another extension or host may have replaced the validated input.
		if (!match) {
			const summary = titleText(toolStepSummary(event.toolName, event.input));
			match = group.find(call => !call.output && call.name === event.toolName && (this.summaries.get(call) ?? "") === summary);
		}
		if (match) match.output = new WeakRef(event.content);
	}

	private removeChild(id: string): boolean {
		// The immediate parent may have returned before this child finished.
		const root = this.owners.get(id);
		if (!root) return false;
		root.children?.delete(id);
		this.nested.delete(id);
		return this.owners.delete(id);
	}

	end(event: Pick<ToolExecutionEndEvent, "toolCallId" | "parentToolCallId" | "toolName" | "result">): boolean {
		const { toolCallId: id, toolName: name } = event;
		if (event.parentToolCallId !== undefined) return this.removeChild(id);
		const group = this.calls.get(id);
		if (!group) return false;
		// Result hooks can delay one sibling or replace its content before the end event.
		let index = group.findIndex(call => call.name === name && call.output && call.output.deref() === event.result?.content);
		if (index < 0) index = group.findIndex(call => call.name === name && call.output);
		// A preflight failure ends the most recently started call without tool_result.
		if (index < 0) index = group.findLastIndex(call => call.name === name);
		if (index < 0) return false;
		const [call] = group.splice(index, 1);
		if (!group.length) this.calls.delete(id);
		this.count--;
		this.summaries.delete(call);
		if (call.children) for (const child of call.children) this.removeChild(child);
		return true;
	}

	clear(): void {
		this.calls.clear();
		this.summaries.clear();
		this.owners.clear();
		this.nested.clear();
		this.count = 0;
		this.lastGroup = undefined;
	}
}
