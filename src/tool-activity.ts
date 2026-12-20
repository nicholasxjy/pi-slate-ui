import type { ToolCallEvent, ToolExecutionEndEvent, ToolExecutionStartEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { singleLine, toolStepSummary } from "./tools.ts";

const CREDENTIAL = /(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]|\bBearer\s+\S|:\/\/[^\s/]+:[^\s/]+@/i;
const CREDENTIAL_FLAG = /--[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization)\s+\S/i;

export function titleText(text: string): string {
	if (!text) return "";
	const plain = text.replace(/\p{Bidi_Control}/gu, "").replace(/\s+/gu, " ").trim();
	if (!plain || CREDENTIAL.test(plain) || CREDENTIAL_FLAG.test(plain) || visibleWidth(plain.replace(/\s/g, "")) === 0) return "";
	// Even plain text can acquire SGR resets when pi-tui truncates it.
	return stripTerminalSequences(truncateToWidth(plain, 80, "…"));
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

	get phase(): string | undefined {
		if (this.count > 1) return `Running ${this.count} tools`;
		const call = this.calls.values().next().value?.[0];
		return call && toolPhaseLabel(call.name);
	}

	get summary(): string | undefined {
		return this.summaries.values().next().value ?? this.nested.values().next().value;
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
	}
}
