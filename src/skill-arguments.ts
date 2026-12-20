import { isDeepStrictEqual } from "node:util";
import type { UserMessage } from "@earendil-works/pi-ai";
import { parseSkillBlock, type ContextWithSystemEvent, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";

// Version the substitution grammar. Only entry IDs and changed block indices go to disk.
const EXPANSION_ENTRY = "pi-slate-ui:skill-arguments:v1";
type Manager = ExtensionContext["sessionManager"];
type Source = { id?: string; message: UserMessage; parts?: number[] };
type RequestSkill = { index: number; message: UserMessage };

function substituteArguments(body: string, args: string): string {
	const words = args.split(/\s+/u).filter(Boolean);
	const placeholders = /\$\{ARGUMENTS(?:\[(0|[1-9]\d*)\])?\}|\$ARGUMENTS\b(?:\[(0|[1-9]\d*)\])?|\$(0|[1-9]\d*)(?!\d)/gu;
	return body.replace(placeholders, (placeholder, braced: string | undefined, indexed: string | undefined, short: string | undefined) => {
		const index = braced ?? indexed ?? short;
		if (index === undefined) return args;
		const position = Number(index);
		if (short !== undefined && position >= words.length + 20) return placeholder;
		return words[position] ?? "";
	});
}

function candidate(text: string): boolean {
	return text.startsWith("<skill ") && text.includes("$");
}

function hasCandidate({ content }: UserMessage): boolean {
	return typeof content === "string" ? candidate(content) : content.some(part => part.type === "text" && candidate(part.text));
}

function groupSkills(messages: ContextWithSystemEvent["messages"]): RequestSkill[][] {
	const byTimestamp = new Map<number, RequestSkill[][]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "user" || !hasCandidate(message)) continue;
		const groups = byTimestamp.get(message.timestamp) ?? [];
		const group = groups.find(items => isDeepStrictEqual(items[0].message.content, message.content));
		if (group) group.push({ index, message });
		else groups.push([{ index, message }]);
		byTimestamp.set(message.timestamp, groups);
	}
	return Array.from(byTimestamp.values()).flat();
}

function validParts(parts: unknown, content: UserMessage["content"]): parts is number[] {
	if (!Array.isArray(parts) || !parts.length) return false;
	if (typeof content === "string") return parts.length === 1 && parts[0] === 0;
	return parts.every((index, i) => {
		if (!Number.isSafeInteger(index) || index < 0 || (i > 0 && index <= parts[i - 1])) return false;
		const part = content[index];
		return part?.type === "text" && candidate(part.text);
	});
}

function substitute(text: string, allowed: (name: string, location: string) => boolean): string {
	if (!candidate(text)) return text;
	const expanded = parseSkillBlock(text);
	if (!expanded || !allowed(expanded.name, expanded.location)) return text;
	const contentStart = `<skill name="${expanded.name}" location="${expanded.location}">\n`.length;
	const preludeEnd = expanded.content.indexOf("\n\n");
	const bodyStart = expanded.content.startsWith("References are relative to ") && preludeEnd >= 0 ? preludeEnd + 2 : 0;
	const body = expanded.content.slice(bodyStart);
	return text.slice(0, contentStart + bodyStart) + substituteArguments(body, expanded.userMessage ?? "") +
		text.slice(contentStart + expanded.content.length);
}

function expand(message: UserMessage, parts: number[], allowed: (name: string, location: string, index: number) => boolean): UserMessage {
	const original = message.content;
	if (typeof original === "string") {
		const content = substitute(original, (name, path) => allowed(name, path, 0));
		if (content === original) return message;
		parts.push(0);
		return { ...message, content };
	}
	let content: typeof original | undefined;
	for (let i = 0; i < original.length; i++) {
		const part = original[i];
		if (part.type !== "text") continue;
		const text = substitute(part.text, (name, path) => allowed(name, path, i));
		if (text === part.text) continue;
		parts.push(i);
		(content ??= original.slice())[i] = { ...part, text };
	}
	return content ? { ...message, content } : message;
}

/** Pi clones the request context and strips entry IDs. Match only unchanged source
 * messages on the active path, including their order for identical timestamps. */
export function skillArguments(pi: Pick<ExtensionAPI, "appendEntry">, isLoaded: (name: string, location: string) => boolean) {
	const sources = new Map<number, Source[]>();
	let leaf: string | null | undefined;

	function reset() {
		sources.clear();
		leaf = undefined;
	}

	function index(entry: SessionEntry, manager: Manager, projected?: ContextWithSystemEvent["messages"]) {
		if (entry.type === "message" && entry.message.role === "user") {
			const message = projected ? projected[0] : entry.message;
			if (message?.role !== "user" || !hasCandidate(message)) return;
			// An edited message occupies its own slot but cannot inherit the original's record.
			const id = isDeepStrictEqual(message.content, entry.message.content) ? entry.id : undefined;
			const bucket = sources.get(message.timestamp) ?? [];
			bucket.push({ id, message });
			sources.set(message.timestamp, bucket);
		} else if (entry.type === "custom" && entry.customType === EXPANSION_ENTRY) {
			const data = entry.data as { id?: unknown; parts?: unknown } | undefined;
			if (typeof data?.id !== "string") return;
			const target = manager.getEntry(data.id);
			if (target?.type !== "message" || target.message.role !== "user") return;
			const source = sources.get(target.message.timestamp)?.find(item => item.id === target.id);
			if (source && validParts(data.parts, source.message.content)) source.parts ??= data.parts;
		}
	}

	// Build lazily on the first skill request. Subsequent requests only visit new entries.
	function sync(manager: Manager) {
		const current = manager.getLeafId();
		if (leaf === current) return;
		if (leaf) {
			const added: SessionEntry[] = [];
			let entry = manager.getLeafEntry();
			while (entry && entry.id !== leaf && entry.type !== "compaction" && entry.type !== "context_edit") {
				added.push(entry);
				entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
			}
			if (entry?.id === leaf) {
				for (const item of added.reverse()) index(item, manager);
				leaf = current;
				return;
			}
		}
		reset();
		// Pi resolves omissions and replacements before hooks see the message list.
		for (const { sourceEntry, messages } of manager.buildSessionProjection().entries) {
			index(sourceEntry, manager, messages);
		}
		leaf = current;
	}

	function projectSkill(message: UserMessage, source?: Source) {
		const parts: number[] = [];
		const outgoing = expand(message, parts, (name, path, part) => source?.parts?.includes(part) ?? isLoaded(name, path));
		if (parts.length && source?.id && !source.parts) {
			// The user entry is durable by context_with_system, even before a reply or an abort.
			pi.appendEntry(EXPANSION_ENTRY, { id: source.id, parts });
			source.parts = parts;
		}
		return outgoing;
	}

	function project(event: ContextWithSystemEvent, ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return;
		const groups = groupSkills(event.messages);
		if (!groups.length) return;
		sync(ctx.sessionManager);
		let messages: typeof event.messages | undefined;
		for (const group of groups) {
			const { timestamp, content } = group[0].message;
			const matches = sources.get(timestamp)?.filter(item => isDeepStrictEqual(item.message.content, content));
			// An earlier hook may have trimmed or duplicated identical messages. Only
			// pair occurrences in order if both lists agree on their count.
			for (const [position, { index, message }] of group.entries()) {
				const source = matches?.length === group.length ? matches[position] : undefined;
				const outgoing = projectSkill(message, source);
				if (outgoing !== message) (messages ??= event.messages.slice())[index] = outgoing;
			}
		}
		if (messages) return { messages };
	}

	return { reset, project };
}
