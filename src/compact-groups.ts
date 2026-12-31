import { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Component, type TerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { hasPluginAlert } from "./tool-body.ts";
import { codemodeUnsavedTruncationError, compactToolCategory, compactToolLabel, countDiffChanges, skillNameFromPath } from "./tools.ts";

export interface ExpandedGroupState {
	ownedThoughts: Set<AssistantMessageComponent>;
}

export interface CompactGroup {
	members: Component[];
	tools: ToolExecutionComponent[];
	thoughts: AssistantMessageComponent[];
	expanded: boolean;
	expandedState?: ExpandedGroupState;
}

export interface CompactMemberRole {
	kind: "leader" | "follower";
	group: CompactGroup;
	needsLeadSpacer: boolean;
}

export interface CompactGroupOptions {
	groupRunning: () => boolean;
	isEmptyAssistant: (component: Component) => boolean;
	isThoughtOnlyCandidate: (component: Component) => boolean;
	isThoughtOnlyCollapsed: (component: Component) => boolean;
	collapseThought: (component: AssistantMessageComponent) => void;
	isFailedTool: (component: ToolExecutionComponent) => boolean;
	getExpandedState: (tool: ToolExecutionComponent) => ExpandedGroupState | undefined;
}

export const EMPTY_LINES: readonly string[] = Object.freeze([]);

const EXPLORE_TOOLS = new Set(["read", "grep", "search", "find", "glob", "ls"]);
const SEARCH_TOOLS = new Set(["grep", "search", "find", "glob"]);
const MUTATE_TOOLS = new Set(["edit", "write"]);
const EXEC_TOOLS = new Set(["bash", "powershell", "bg_run", "codemode"]);

interface ToolInternals {
	toolName?: string;
	args?: unknown;
	isPartial?: boolean;
	expanded?: boolean;
	hideComponent?: boolean;
	result?: { isError?: boolean; details?: unknown; content?: unknown[] };
	imageComponents?: unknown[];
	callRendererComponent?: { nativeBody?: unknown; nativeFolded?: boolean };
	resultRendererComponent?: { nativeBody?: unknown; nativeFolded?: boolean };
	getRenderShell?: () => string;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: {};
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function toolInternals(component: ToolExecutionComponent): ToolInternals {
	return component as unknown as ToolInternals;
}

function rawToolPath(tool: ToolExecutionComponent, defaultDot = false): string {
	const args = asRecord(toolInternals(tool).args);
	const raw = asString(args.path) || asString(args.file_path);
	return raw || (defaultDot ? "." : "");
}

const ABORTED_LAST_LINE = /^(?:Command aborted|Operation aborted|Aborted after \d+ retry attempts?)$/;
const CODEMODE_SCRIPT_ABORTED =
	/(?:^|\n)Script error:\nScript aborted: [^\r\n]+\n\n(?:The script did not start\.|No tool calls were made\.|Tool calls made before the failure \(they are not undone\): [^\r\n]+)(?:\n+Note: models\.generateImages\(\) returned \d+ images? that the script did not show\.[^\r\n]*)?$/;
const SHELL_TRUNCATION_TAIL =
	/(?:^|\n)\[Showing (?:last [^\r\n\]]+ of line \d+ \(line is [^\r\n\]]+\)|lines \d+-\d+ of \d+(?: \([^\r\n\]]+ limit\))?)\. (?:Full output|Could not save the full output): [^\r\n]+\]\n\n(?:Command timed out after [^\r\n]+|Command terminated without an exit code)$/;

function toolResultText(result: NonNullable<ToolInternals["result"]>): string {
	if (!Array.isArray(result.content)) return "";
	const parts: string[] = [];
	for (const item of result.content) {
		if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
			const text = asString((item as { text?: unknown }).text);
			if (text) parts.push(text);
		}
	}
	return parts.join("\n");
}

function hasInlineExecutionNotice(toolName: string, result: NonNullable<ToolInternals["result"]>): boolean {
	if (toolName === "codemode" && codemodeUnsavedTruncationError(result.content)) return true;
	if (!result.isError) return false;
	const trimmed = toolResultText(result).replace(/\r\n/g, "\n").trim();
	if (!trimmed) return false;
	const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim();
	if (ABORTED_LAST_LINE.test(lastLine)) return true;
	if (toolName === "codemode") return trimmed.startsWith("Script failed\n") && CODEMODE_SCRIPT_ABORTED.test(trimmed);
	return (toolName === "bash" || toolName === "powershell") && SHELL_TRUNCATION_TAIL.test(trimmed);
}

function hasCodemodeSubcallError(toolName: string, result: NonNullable<ToolInternals["result"]>): boolean {
	if (toolName !== "codemode") return false;
	const details = asRecord(result.details);
	return Array.isArray(details.calls) &&
		details.calls.some(call => call && typeof call === "object" && asString((call as Record<string, unknown>).status) === "error");
}

function hasToolResultWarningOrMedia(toolName: string, result: NonNullable<ToolInternals["result"]>): boolean {
	const details = asRecord(result.details);
	if (toolName === "Agent" && details.status && details.status !== "completed") return true;
	if (toolName === "SubagentWorkflow" && details.taskId) return true;
	if (details.aborted === true || hasPluginAlert(details)) return true;
	if (Boolean(asRecord(details.truncation).truncated)) return true;
	if (Boolean(asString(details.fullOutputPath))) return true;
	if (Boolean(asString(details.fullOutputError))) return true;
	if (Boolean(asString(details.imageUnsupportedByModel).trim())) return true;
	if (hasInlineExecutionNotice(toolName, result)) return true;
	if (
		Array.isArray(result.content) &&
		result.content.some(item => item && typeof item === "object" && (item as { type?: unknown }).type === "image")
	) {
		return true;
	}
	return false;
}

function eligibleTool(component: Component, groupRunning: boolean, options: CompactGroupOptions): ToolExecutionComponent | undefined {
	if (!(component instanceof ToolExecutionComponent)) return undefined;
	const host = toolInternals(component);
	const toolName = host.toolName ?? "";
	if (host.hideComponent) return undefined;
	if (host.result?.isError && !EXEC_TOOLS.has(toolName)) return undefined;
	if (host.isPartial ? !groupRunning : !host.result) return undefined;
	if (host.imageComponents?.length) return undefined;
	if (host.result && hasToolResultWarningOrMedia(toolName, host.result)) return undefined;
	if (host.getRenderShell?.() !== "self") return undefined;
	// Opening a plugin member reveals its native body. Keep the parent header available to close it.
	if (host.expanded && options.getExpandedState(component)) return component;
	for (const renderer of [host.callRendererComponent, host.resultRendererComponent]) {
		if (renderer?.nativeBody && !renderer.nativeFolded) return undefined;
	}
	return component;
}

export function computeCompactGroups(
	children: readonly Component[],
	options: CompactGroupOptions,
) {
	const roles = new Map<Component, CompactMemberRole>();
	const groups: CompactGroup[] = [];
	const tight = new Set<Component>();
	const singles = new Set<Component>();
	const memberToGroup = new Map<Component, CompactGroup>();

	const groupRunning = options.groupRunning();
	let run: CompactGroup | undefined;
	let pendingThoughts: AssistantMessageComponent[] = [];

	const flushRun = () => {
		if (!run) return;
		// Keep trailing thoughts with the work they describe, up to the next visible message.
		let absorbed = 0;
		for (const thought of pendingThoughts) {
			if (!options.isThoughtOnlyCollapsed(thought) && !run.expandedState?.ownedThoughts.has(thought)) break;
			run.members.push(thought);
			run.thoughts.push(thought);
			absorbed++;
		}
		if (absorbed) pendingThoughts.splice(0, absorbed);
		if (run.members.length >= 2) {
			groups.push(run);
			for (const member of run.members) memberToGroup.set(member, run);
		} else if (!options.isFailedTool(run.tools[0])) {
			singles.add(run.tools[0]);
		}
		run = undefined;
	};

	const startRun = (tool: ToolExecutionComponent, expandedState: ExpandedGroupState | undefined) => {
		// Absorb only trailing contiguous thoughts that are either collapsed OR already owned
		// by this expanded group. Independently expanded/selected thoughts stay outside.
		let split = pendingThoughts.length;
		while (split > 0) {
			const candidate = pendingThoughts[split - 1];
			if (options.isThoughtOnlyCollapsed(candidate) || (expandedState !== undefined && expandedState.ownedThoughts.has(candidate))) {
				split--;
			} else {
				break;
			}
		}
		const leading = pendingThoughts.slice(split);
		const members: Component[] = [...leading, tool];
		const thoughts: AssistantMessageComponent[] = [...leading];
		pendingThoughts = [];
		run = {
			members,
			tools: [tool],
			thoughts,
			expanded: expandedState !== undefined,
			expandedState,
		};
	};

	for (let i = 0; i < children.length; i++) {
		const child = children[i];
		if (options.isEmptyAssistant(child)) continue;

		if (child instanceof AssistantMessageComponent && options.isThoughtOnlyCandidate(child)) {
			pendingThoughts.push(child);
			continue;
		}

		const baseTool = eligibleTool(child, groupRunning, options);
		if (baseTool) {
			const host = toolInternals(baseTool);
			const isExpanded = Boolean(host.expanded);
			const toolExpandedState = options.getExpandedState(baseTool);

			if (run) {
				const canJoinTool = !isExpanded || run.expanded || toolExpandedState !== undefined;
				const thoughtsAllowed = pendingThoughts.every(t =>
					options.isThoughtOnlyCollapsed(t) ||
					run!.expandedState?.ownedThoughts.has(t) === true ||
					toolExpandedState?.ownedThoughts.has(t) === true,
				);
				if (canJoinTool && thoughtsAllowed) {
					if (toolExpandedState !== undefined) {
						if (!run.expandedState) {
							// Preserve expanded state when an earlier parallel tool completes before an already-opened group.
							run.expanded = true;
							run.expandedState = toolExpandedState;
						} else if (run.expandedState !== toolExpandedState) {
							for (const t of toolExpandedState.ownedThoughts) run.expandedState.ownedThoughts.add(t);
						}
					}
					if (pendingThoughts.length) {
						run.members.push(...pendingThoughts);
						run.thoughts.push(...pendingThoughts);
						pendingThoughts = [];
					}
					run.members.push(baseTool);
					run.tools.push(baseTool);
					continue;
				}
			}

			// Not continuing the current run.
			flushRun();
			if (!isExpanded || toolExpandedState !== undefined) {
				startRun(baseTool, toolExpandedState);
				continue;
			}
			// Ctrl+O / standalone expanded tool cannot start a new collapsed group.
			pendingThoughts = [];
			continue;
		}

		// Any other component breaks both candidate runs and pending thought merges.
		flushRun();
		pendingThoughts = [];
	}
	flushRun();

	// Mark where a leading spacer can be omitted. The reply renderer checks
	// viewport height on each draw so resizing doesn't require regrouping.
	let previous: "prompt" | "summary" | "tool" | "thought" | undefined;
	for (const child of children) {
		if (options.isEmptyAssistant(child)) continue;
		const previousIsTool = previous === "summary" || previous === "tool";
		const group = memberToGroup.get(child);
		if (group) {
			const childIsFailed = child instanceof ToolExecutionComponent && options.isFailedTool(child);
			if (child === group.members[0]) {
				roles.set(child, { kind: "leader", group, needsLeadSpacer: !previousIsTool && previous !== "prompt" });
			} else {
				const needsLeadSpacer = !previousIsTool || child instanceof AssistantMessageComponent || childIsFailed;
				roles.set(child, { kind: "follower", group, needsLeadSpacer });
			}
			previous = !group.expanded ? "summary" : child instanceof ToolExecutionComponent && !childIsFailed ? "tool" : undefined;
		} else if (child instanceof AssistantMessageComponent) {
			if (previous === "prompt" || previous === "summary") tight.add(child);
			previous = !groupRunning && options.isThoughtOnlyCollapsed(child) ? "thought" : undefined;
		} else if (child instanceof ToolExecutionComponent && !options.isFailedTool(child)) {
			if (previous) tight.add(child);
			previous = singles.has(child) ? "summary" : "tool";
		} else {
			previous = child instanceof UserMessageComponent ? "prompt" : undefined;
		}
	}

	return { roles, groups, tight };
}

function countLabel(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function categoryLabels(tools: readonly ToolExecutionComponent[], skillPaths: ReadonlySet<string>): string[] {
	const counts = new Map<string, number>();
	for (const tool of tools) {
		const name = toolInternals(tool).toolName ?? "";
		if (name === "read" && skillPaths.size && skillPaths.has(rawToolPath(tool))) {
			// Repeated reads of the same skill keep its original position and count once.
			counts.set("Skill", skillPaths.size);
			continue;
		}
		const category = compactToolCategory(name);
		counts.set(category, (counts.get(category) ?? 0) + 1);
	}
	if (counts.size === 1 && counts.has("Other")) return [];
	return Array.from(counts, ([name, n]) => n === 1 ? name : `${n}× ${name === "Skill" ? "Skills" : name}`);
}

// Only hide a suffix of whole categories. The remainder counts hidden categories.
function fitCategoryLabels(labels: readonly string[], budget: number): string {
	const full = labels.join(" · ");
	if (visibleWidth(full) <= budget) return full;
	let prefix = "";
	let best = "";
	for (let i = 0; i < labels.length - 1; i++) {
		prefix += (i ? " · " : "") + labels[i];
		const candidate = `${prefix} · ${labels.length - i - 1} more`;
		if (visibleWidth(candidate) > budget) break;
		best = candidate;
	}
	return best;
}

function summarizeGroup(tools: readonly ToolExecutionComponent[], expanded: boolean) {
	const count = tools.length;
	const calls = countLabel(count, "tool call");
	let running = 0;
	let failed = 0;
	let hasHardError = false;
	const skillPaths = new Set<string>();
	const readPaths = new Set<string>();
	for (const tool of tools) {
		const host = toolInternals(tool);
		if (host.isPartial) running++;
		else if (host.result?.isError) {
			hasHardError = true;
			failed++;
		} else if (host.result && hasCodemodeSubcallError(host.toolName ?? "", host.result)) failed++;
		if (count === 1 || host.toolName !== "read") continue;
		const file = rawToolPath(tool);
		if (skillNameFromPath(file)) skillPaths.add(file);
		else if (file) readPaths.add(file);
	}
	let skills = skillPaths.size;
	if (running) {
		const primary = count === 1 ? singleToolLabel(tools[0]) : `${calls} · ${running} running`;
		const labels = !expanded && count > 1 ? categoryLabels(tools, skillPaths) : [];
		const categories = labels.length > 1 ? labels : undefined;
		return { primary, categories, running, skills, failed, hasHardError, changes: "", added: 0, removed: 0 };
	}

	const changed = new Set<string>();
	let edits = 0;
	let added = 0;
	let removed = 0;
	for (const tool of tools) {
		const host = toolInternals(tool);
		const toolName = host.toolName ?? "";
		if (!MUTATE_TOOLS.has(toolName)) continue;
		edits++;
		const file = rawToolPath(tool);
		if (file) changed.add(file);
		if (toolName === "write") {
			const content = asString(asRecord(host.args).content);
			if (content) added += content.replace(/\r?\n$/, "").split(/\r?\n/).length;
		} else {
			const diff = asString(asRecord(host.result?.details).diff);
			if (diff) {
				const changes = countDiffChanges(diff);
				added += changes.added;
				removed += changes.removed;
			}
		}
	}

	const all = (name: string) => tools.every(t => toolInternals(t).toolName === name);
	const allIn = (names: Set<string>) => tools.every(t => names.has(toolInternals(t).toolName ?? ""));
	const files = countLabel(changed.size || edits, "file");
	let primary = calls;
	let categories: string[] | undefined;
	if (count === 1) primary = singleToolLabel(tools[0]);
	else if (edits === count) primary = `${all("write") ? "Wrote" : "Edited"} ${files}`;
	else if (all("read")) {
		const times = readPaths.size + skills === 1 ? ` (${count}×)` : "";
		if (readPaths.size) primary = `Read ${countLabel(readPaths.size, "file")}${times}`;
		else if (skills) {
			primary = `Read ${countLabel(skills, "skill")}${times}`;
			skills = 0;
		} else primary = `Read ${count} times`;
	} else if (all("ls")) {
		const paths = new Set(tools.map(t => rawToolPath(t, true)));
		const times = paths.size === 1 ? ` (${count}×)` : "";
		primary = `Listed ${paths.size} ${paths.size === 1 ? "directory" : "directories"}${times}`;
	} else if (allIn(SEARCH_TOOLS)) primary = `Searched ${count} times`;
	else if (expanded && allIn(EXPLORE_TOOLS)) primary = `Explored ${count} steps`;
	else if (allIn(EXEC_TOOLS) && (expanded || all(toolInternals(tools[0]).toolName ?? ""))) {
		primary = `Ran ${count} ${all("codemode") ? "Code Mode scripts" : "commands"}`;
	} else if (!expanded) {
		categories = categoryLabels(tools, skillPaths);
		skills = 0;
	}
	const changes = edits && edits < count ? ` · ${files} changed` : "";
	return { primary, categories, running, skills, failed, hasHardError, changes, added, removed };
}

function singleToolLabel(tool: ToolExecutionComponent): string {
	const host = toolInternals(tool);
	return compactToolLabel(host.toolName ?? "", host.callRendererComponent?.nativeBody ? {} : host.args, Boolean(host.isPartial));
}

export function formatCompactGroupRow(
	group: CompactGroup,
	width: number,
	theme: Theme,
	expanded: boolean,
): string {
	if (width < 1) return "";
	const prefix = width >= 12 ? `  ${theme.fg("borderMuted", "│")} ` : "";
	const room = width - (prefix ? 4 : 0);
	const { primary, categories, running, skills, failed, hasHardError, changes, added, removed } = summarizeGroup(group.tools, expanded);
	const failColor: ThemeColor = hasHardError ? "error" : "warning";
	const glyph = expanded
		? theme.fg("dim", "▾ ")
		: running
			? theme.fg("accent", "▸ ")
			: failed > 0
				? ""
				: theme.fg("dim", "✓ ");
	const primaryColor: ThemeColor = running ? "toolOutput" : expanded ? "muted" : "dim";
	const detailStyled = changes ? theme.fg("dim", changes) : "";
	const diffStyled = (added ? ` ${theme.fg(expanded ? "toolDiffAdded" : "muted", `+${added}`)}` : "") +
		(removed ? ` ${theme.fg(expanded ? "toolDiffRemoved" : "muted", `-${removed}`)}` : "");
	const skillStyled = skills ? theme.fg("dim", ` · ${countLabel(skills, "skill")}`) : "";
	const failure = failed ? theme.style(theme.fg(failColor, `✗ ${failed} failed`), { bold: true }) : "";
	const failStyled = failure ? theme.fg("dim", " · ") + failure : "";
	if (categories?.length) {
		// Keep settled labels in place as the running count changes and disappears.
		const status = running ? theme.fg("dim", " · ") + theme.fg("toolOutput", `${running} running`) : "";
		const budget = room - visibleWidth(glyph + diffStyled + failStyled);
		const text = fitCategoryLabels(categories, budget - visibleWidth(status));
		if (text) {
			const detail = changes && visibleWidth(text + detailStyled) <= budget ? detailStyled : "";
			return prefix + glyph + theme.fg("dim", text) + status + detail + diffStyled + failStyled;
		}
		const short = running ? `${running} running` : `${group.tools.length} calls`;
		if (visibleWidth(short) <= budget) return prefix + glyph + theme.fg(primaryColor, short) + diffStyled + failStyled;
		const totals = glyph + diffStyled.trimStart() + failStyled;
		if (diffStyled && visibleWidth(totals) <= room) return prefix + totals;
		if (failure && visibleWidth(failure) <= room) return prefix + failure;
		if (!failure) return prefix + truncateToWidth(glyph + theme.fg(primaryColor, short), room, "…");
	}
	const label = glyph + theme.fg(primaryColor, primary);
	const full = label + detailStyled + diffStyled + skillStyled + failStyled;
	if (visibleWidth(full) <= room) return prefix + full;
	if (running && group.tools.length > 1) {
		const live = label + failStyled;
		if (visibleWidth(live) <= room) return prefix + live;
		const counts = glyph + theme.fg(primaryColor, `${running} running`) + failStyled;
		if (visibleWidth(counts) <= room) return prefix + counts;
	}
	if (detailStyled && skillStyled) {
		const withoutFiles = label + diffStyled + skillStyled + failStyled;
		if (visibleWidth(withoutFiles) <= room) return prefix + withoutFiles;
	}
	if (failStyled) {
		const noDetail = label + diffStyled + failStyled;
		if (visibleWidth(noDetail) <= room) return prefix + noDetail;
		if (diffStyled) {
			const avail = room - visibleWidth(glyph + diffStyled + failStyled);
			if (avail >= 2) {
				return prefix + glyph + theme.fg(primaryColor, truncateToWidth(primary, avail, "…")) + diffStyled + failStyled;
			}
		}
		const avail = room - visibleWidth(glyph + failStyled);
		if (avail >= 2) {
			return prefix + glyph + theme.fg(primaryColor, truncateToWidth(primary, avail, "…")) + failStyled;
		}
		// Drop the rail, then the expansion arrow, before shortening the failure count.
		const failureWidth = visibleWidth(glyph + failure);
		if (failureWidth <= room) return prefix + glyph + failure;
		if (failureWidth <= width) return glyph + failure;
		if (visibleWidth(failure) <= width) return failure;
		const short = `✗ ${failed}`;
		return theme.fg(failColor, visibleWidth(short) <= width ? short : "✗");
	}
	return prefix + truncateToWidth(label + diffStyled, room, "…");
}

interface RowCacheEntry {
	width: number;
	expanded: boolean;
	needsLeadSpacer: boolean;
	themeName: string | undefined;
	colorMode: TerminalColorMode;
	themeColors: unknown;
	group: CompactGroup;
	summaryLine: string;
	collapsedRows: readonly string[];
	expandedOrigLines?: readonly string[];
	expandedHadSpacer?: boolean;
	expandedRows?: readonly string[];
}

export class CompactGroupTracker {
	private expandedByTool = new WeakMap<ToolExecutionComponent, ExpandedGroupState>();
	private readonly rowCaches = new WeakMap<Component, RowCacheEntry>();
	private planRoles = new Map<Component, CompactMemberRole>();
	private tight = new Set<Component>();
	private dirty = true;
	private inFrame = false;
	private lastChildrenRef?: readonly Component[];
	private lastGroupRunning?: boolean;
	private lastChildrenLength = -1;
	private lastFirstChild?: Component;
	private lastLastChild?: Component;
	private revision = 0;

	private readonly theme: Theme;
	private readonly requestRender: () => void;
	private readonly options: Omit<CompactGroupOptions, "getExpandedState">;

	constructor(
		theme: Theme,
		requestRender: () => void,
		options: Omit<CompactGroupOptions, "getExpandedState">,
	) {
		this.theme = theme;
		this.requestRender = requestRender;
		this.options = options;
	}

	get planRevision() { return this.revision; }

	groupsRunningTools(): boolean {
		return this.options.groupRunning();
	}

	markDirty(): void {
		this.dirty = true;
	}

	invalidate(): void {
		this.dirty = true;
		this.lastChildrenRef = undefined;
		this.lastGroupRunning = undefined;
	}

	clearExpandedGroups(): void {
		this.expandedByTool = new WeakMap();
		this.invalidate();
	}

	dispose(): void {
		this.planRoles.clear();
		this.tight.clear();
		this.expandedByTool = new WeakMap();
		this.invalidate();
		this.inFrame = false;
		this.lastChildrenLength = -1;
		this.lastFirstChild = undefined;
		this.lastLastChild = undefined;
	}

	private getFullOptions(groupRunning: boolean): CompactGroupOptions {
		return {
			...this.options,
			groupRunning: () => groupRunning,
			getExpandedState: (tool) => this.expandedByTool.get(tool),
		};
	}

	private needsSync(children: readonly Component[], groupRunning: boolean): boolean {
		return this.dirty ||
			this.lastGroupRunning !== groupRunning ||
			this.lastChildrenRef !== children ||
			this.lastChildrenLength !== children.length ||
			this.lastFirstChild !== children[0] ||
			this.lastLastChild !== children[children.length - 1];
	}

	sync(chat: { children: readonly Component[] }): void {
		const children = chat.children;
		const groupRunning = this.options.groupRunning();
		if (!this.needsSync(children, groupRunning)) return;
		const { roles, groups, tight } = computeCompactGroups(children, this.getFullOptions(groupRunning));
		// Propagate expanded group identity to any newly merged parallel tools and newly absorbed thoughts.
		for (const group of groups) {
			if (group.expanded && group.expandedState) {
				for (const tool of group.tools) {
					this.expandedByTool.set(tool, group.expandedState);
				}
				for (const thought of group.thoughts) {
					group.expandedState.ownedThoughts.add(thought);
				}
			}
		}
		this.planRoles = roles;
		this.tight = tight;
		this.dirty = false;
		this.revision++;
		this.lastGroupRunning = groupRunning;
		this.lastChildrenRef = children;
		this.lastChildrenLength = children.length;
		this.lastFirstChild = children[0];
		this.lastLastChild = children[children.length - 1];
	}

	beginFrame(chat: { children: readonly Component[] }): void {
		this.sync(chat);
		this.inFrame = true;
	}

	endFrame(): void {
		this.inFrame = false;
	}

	getRole(chat: { children: readonly Component[] }, component: Component): CompactMemberRole | undefined {
		if (!this.inFrame) this.sync(chat);
		return this.planRoles.get(component);
	}

	omitLeadingSpace(component: Component): boolean {
		return this.tight.has(component);
	}

	setGroupExpanded(group: CompactGroup, expanded: boolean): void {
		if (expanded) {
			const state: ExpandedGroupState = group.expandedState ?? { ownedThoughts: new Set(group.thoughts) };
			for (const thought of group.thoughts) state.ownedThoughts.add(thought);
			for (const tool of group.tools) this.expandedByTool.set(tool, state);
		} else {
			for (const tool of group.tools) {
				this.expandedByTool.delete(tool);
				if (toolInternals(tool).expanded) tool.setExpanded(false);
			}
			for (const thought of group.thoughts) {
				this.options.collapseThought(thought);
			}
		}
		this.invalidate();
		for (const member of group.members) {
			this.rowCaches.delete(member);
			// Do not call invalidate() on AssistantMessageComponent members: that re-runs updateContent()
			// on historical messages and rewrites ThinkingTranscript.latest (breaking Ctrl+E).
			if (!(member instanceof AssistantMessageComponent)) {
				member.invalidate?.();
			}
		}
		this.requestRender();
	}

	renderLeader(
		component: Component,
		group: CompactGroup,
		needsLeadSpacer: boolean,
		width: number,
		origLines?: readonly string[],
	): readonly string[] {
		const themeName = this.theme.name;
		const colorMode = this.theme.getColorMode();
		const themeColors = this.theme.colors;
		const cached = this.rowCaches.get(component);
		if (
			cached &&
			cached.width === width &&
			cached.expanded === group.expanded &&
			cached.needsLeadSpacer === needsLeadSpacer &&
			cached.themeName === themeName &&
			cached.colorMode === colorMode &&
			cached.themeColors === themeColors &&
			cached.group === group &&
			(!group.expanded || cached.expandedOrigLines === origLines)
		) {
			return group.expanded ? (cached.expandedRows ?? cached.collapsedRows) : cached.collapsedRows;
		}
		const summaryLine = formatCompactGroupRow(group, width, this.theme, group.expanded);
		if (!group.expanded) {
			const collapsedRows: readonly string[] = needsLeadSpacer ? ["", summaryLine] : [summaryLine];
			this.rowCaches.set(component, {
				width, expanded: false, needsLeadSpacer, themeName, colorMode, themeColors,
				group, summaryLine, collapsedRows,
			});
			return collapsedRows;
		}
		const lines = origLines ?? [];
		const stripSpacer = component instanceof ToolExecutionComponent && lines[0] === "";
		const ownBody = stripSpacer ? lines.slice(1) : lines;
		const expandedRows: readonly string[] = needsLeadSpacer
			? ["", summaryLine, ...ownBody]
			: [summaryLine, ...ownBody];
		this.rowCaches.set(component, {
			width, expanded: true, needsLeadSpacer, themeName, colorMode, themeColors,
			group, summaryLine, collapsedRows: [], expandedOrigLines: lines,
			expandedHadSpacer: stripSpacer, expandedRows,
		});
		return expandedRows;
	}

	getExpandedLeaderSpacerInfo(component: Component): boolean {
		return this.rowCaches.get(component)?.expandedHadSpacer ?? false;
	}
}
