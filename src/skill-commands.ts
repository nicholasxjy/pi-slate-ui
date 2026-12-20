import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { skillArguments } from "./skill-arguments.ts";

const NATIVE_PREFIX = "skill:";

type Command = ReturnType<ExtensionAPI["getCommands"]>[number];
type SkillCommand = {
	name: string;
	native: string;
	alias?: string;
	filePath: string;
	description?: string;
	hint?: string;
	listed: boolean;
	sharesNativeName: boolean;
};

function commandCounts(names: Iterable<string>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	return counts;
}

function collisionScope({ scope, origin, source, baseDir }: Command["sourceInfo"]): string {
	if (origin === "package") {
		const npmName = /^npm:(?:@[^/@]+\/)?([^/@]+)(?:@.+)?$/u.exec(source)?.[1];
		const packageName = npmName ?? (baseDir && basename(baseDir));
		if (packageName && /^[\w.-]+$/u.test(packageName)) return packageName;
	}
	return scope === "project" ? "local" : scope;
}

function skillCatalog(commands: Command[], menu: AutocompleteItem[]) {
	const menuCounts = commandCounts(menu.map(item => item.value));
	const otherCounts = commandCounts(commands.filter(command => command.source !== "skill").map(command => command.name));
	const occupied = new Set([...menuCounts.keys(), ...otherCounts.keys()]);
	const aliases = new Map<string, SkillCommand>();
	const native = new Map<string, SkillCommand>();
	for (const command of commands) {
		if (command.source !== "skill" || !command.name.startsWith(NATIVE_PREFIX) || native.has(command.name)) continue;
		const otherCount = otherCounts.get(command.name) ?? 0;
		// Pi lists loaded skills in getCommands() even when its menu setting is off.
		const listed = (menuCounts.get(command.name) ?? 0) > otherCount;
		const name = command.name.slice(NATIVE_PREFIX.length);
		const filePath = command.sourceInfo.path;
		let hint: string | undefined;
		let invocable = true;
		if (listed) {
			try {
				const { frontmatter } = parseFrontmatter(readFileSync(filePath, "utf8"));
				invocable = frontmatter["user-invocable"] !== false;
				const value = frontmatter["argument-hint"];
				if (typeof value === "string") hint = value.trim() || undefined;
			} catch { /* Pi remains responsible for validating and loading the skill. */ }
		}
		const candidate = occupied.has(name) ? `${collisionScope(command.sourceInfo)}:${name}` : name;
		const alias = listed && invocable && /^[^/\s]+$/u.test(candidate) && !occupied.has(candidate) ? candidate : undefined;
		const description = hint ? [hint, command.description].filter(Boolean).join(" ") : command.description;
		const skill = { name, native: command.name, alias, filePath, description, hint, listed, sharesNativeName: otherCount > 0 };
		native.set(command.name, skill);
		if (!alias) continue;
		occupied.add(alias);
		aliases.set(`/${alias}`, skill);
	}
	return { aliases, native };
}

type Catalog = ReturnType<typeof skillCatalog>;

/** The whitespace-delimited slash token ending at the cursor, outside the leading command. */
export function inlineSkillPrefix(lines: readonly string[], line: number, col: number): string | undefined {
	const current = lines[line] ?? "";
	if (col < current.length && !/\s/u.test(current[col])) return;
	const before = current.slice(0, col);
	const token = /(?:^|\s)(\/[^/\s]*)$/u.exec(before)?.[1];
	if (token && (line > 0 || before.trimStart() !== token)) return token;
}

function wrapProvider(
	base: AutocompleteProvider,
	catalog: Promise<Catalog | undefined>,
	signal: AbortSignal,
	tokens: ReadonlySet<string>,
): AutocompleteProvider {
	const inlineItems = new WeakSet<AutocompleteItem>();
	return {
		triggerCharacters: base.triggerCharacters,
		shouldTriggerFileCompletion: base.shouldTriggerFileCompletion?.bind(base),
		applyCompletion(lines, line, col, item, prefix) {
			if (!inlineItems.has(item)) return base.applyCompletion(lines, line, col, item, prefix);
			const alias = `/${item.value}`;
			if (!tokens.has(alias) || inlineSkillPrefix(lines, line, col) !== prefix) return { lines, cursorLine: line, cursorCol: col };
			const start = col - prefix.length;
			const current = lines[line] ?? "";
			const updated = [...lines];
			updated[line] = current.slice(0, start) + alias + current.slice(col);
			return { lines: updated, cursorLine: line, cursorCol: start + alias.length };
		},
		async getSuggestions(lines, line, col, options) {
			const suggestions = await base.getSuggestions(lines, line, col, options);
			if (options.force) return suggestions;
			const prefix = (lines[line] ?? "").slice(0, col).trimStart();
			const inline = inlineSkillPrefix(lines, line, col);
			if (!inline && (!/^\/[^/\s]*$/u.test(prefix) || (suggestions && suggestions.prefix !== prefix))) return suggestions;
			const commands = await catalog;
			if (!commands || signal.aborted || options.signal.aborted) return suggestions;
			const aliases: AutocompleteItem[] = [];
			for (const [token, skill] of commands.aliases) {
				if (tokens.has(token)) aliases.push({ value: token.slice(1), label: token.slice(1), description: skill.description });
			}
			if (inline) {
				// Give a command's own argument provider priority over inline skills.
				if (suggestions && (suggestions.prefix !== inline || (line === 0 && prefix.startsWith("/")))) return suggestions;
				const items = fuzzyFilter(aliases, inline.slice(1), item => item.value);
				if (!items.length) return line > 0 && prefix === inline ? null : suggestions;
				for (const item of items) inlineItems.add(item);
				return { items, prefix: inline };
			}
			if (!commands.native.size) return suggestions;
			const query = prefix.slice(1);
			// Leave an exact native invocation in the editor for Pi to submit verbatim.
			if (commands.native.has(query)) return null;
			const currentItems = suggestions?.items ?? [];
			const retained = currentItems.filter((item, index) => {
				const skill = commands.native.get(item.value);
				// Pi appends native skills after other commands with the same name.
				return !skill?.listed || (skill.sharesNativeName && index !== currentItems.findLastIndex(other => other.value === item.value));
			});
			const retainedValues = new Set(retained.map(item => item.value));
			const matches = fuzzyFilter(aliases.filter(item => !retainedValues.has(item.value)), query, item => item.value);
			if (!matches.length) return retained.length ? { items: retained, prefix } : null;
			const ranked = fuzzyFilter([...retained, ...matches], query, item => item.value);
			const rankedSet = new Set(ranked);
			const items = [...ranked, ...retained.filter(item => !rankedSet.has(item))];
			return { items, prefix };
		},
	};
}

export function installSkillCommands(pi: Pick<ExtensionAPI, "on" | "getCommands" | "appendEntry">): {
	tokens(): ReadonlySet<string>;
	invocation(name: string): string;
	hint(token: string): string | undefined;
	enabled(name: string): boolean;
	toggle(name: string): void;
} {
	const tokens = new Set<string>();
	const disabled = new Set<string>();
	let catalog: Catalog | undefined;
	let probe: AbortController | undefined;
	const argumentsHistory = skillArguments(pi, (name, path) => catalog?.native.get(`${NATIVE_PREFIX}${name}`)?.filePath === path);

	function refreshTokens() {
		tokens.clear();
		for (const [token, skill] of catalog?.aliases ?? []) {
			if (!disabled.has(skill.name)) tokens.add(token);
		}
	}

	function resetCatalog() {
		probe?.abort();
		probe = undefined;
		catalog = undefined;
		tokens.clear();
	}

	function resetSession() {
		resetCatalog();
		disabled.clear();
		argumentsHistory.reset();
	}

	pi.on("session_start", async (_event, ctx) => {
		resetSession();
		if (ctx.mode !== "tui") return;
		let ready: Promise<Catalog | undefined> | undefined;
		ctx.ui.addAutocompleteProvider(base => {
			resetCatalog();
			probe = new AbortController();
			const { signal } = probe;
			const commands = pi.getCommands();
			ready = (async () => {
				const root = await base.getSuggestions(["/"], 0, 1, { signal });
				if (signal.aborted) return;
				catalog = skillCatalog(commands, root?.items ?? []);
				refreshTokens();
				return catalog;
			})().catch(() => undefined);
			return wrapProvider(base, ready, signal, tokens);
		});
		await ready;
	});
	pi.on("session_shutdown", resetSession);
	pi.on("input", (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive") return;
		const command = /^\s*(\/\S+)(?:\s+([\s\S]*))?$/u.exec(event.text);
		if (!command || !tokens.has(command[1])) return;
		const skill = catalog?.aliases.get(command[1]);
		if (!skill) return;
		const args = command[2];
		return { action: "transform", text: `/${skill.native}${args ? ` ${args}` : ""}`, images: event.images };
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui" || !disabled.size) return;
		event.systemPromptOptions.skills = event.systemPromptOptions.skills.filter(skill => !disabled.has(skill.name));
	});
	pi.on("session_tree", argumentsHistory.reset);
	pi.on("session_compact", argumentsHistory.reset);
	pi.on("context_with_system", argumentsHistory.project);

	return {
		tokens: () => tokens,
		invocation(name) {
			const native = `${NATIVE_PREFIX}${name}`;
			const alias = catalog?.native.get(native)?.alias;
			return alias && tokens.has(`/${alias}`) ? `/${alias}` : `/${native}`;
		},
		hint(token) {
			return tokens.has(token) ? catalog?.aliases.get(token)?.hint : undefined;
		},
		enabled(name) {
			return !!catalog?.native.has(`${NATIVE_PREFIX}${name}`) && !disabled.has(name);
		},
		toggle(name) {
			if (!catalog?.native.has(`${NATIVE_PREFIX}${name}`)) return;
			if (!disabled.delete(name)) disabled.add(name);
			refreshTokens();
		},
	};
}
