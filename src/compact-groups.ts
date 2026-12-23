import { basename, dirname, sep } from "node:path";
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TerminalColorMode, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { countDiffChanges, duration, singleLine, terminalText, toolStepSummary } from "./tools.ts";

export type CompactPhase = "explore" | "mutate" | "exec";

export interface ExpandedGroupState {
	ownedThoughts: Set<AssistantMessageComponent>;
}

export interface CompactGroup {
	phase: CompactPhase;
	firstTool: ToolExecutionComponent;
	members: Component[];
	tools: ToolExecutionComponent[];
	thoughts: AssistantMessageComponent[];
	expanded: boolean;
	expandedState?: ExpandedGroupState;
}

export type CompactMemberRole =
	| { kind: "leader"; group: CompactGroup; needsLeadSpacer: boolean }
	| { kind: "follower"; group: CompactGroup }
	| { kind: "tight-thought" };

export interface CompactGroupOptions {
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
	cwd?: string;
	isPartial?: boolean;
	expanded?: boolean;
	hideComponent?: boolean;
	result?: { isError?: boolean; details?: unknown; durationMs?: number; content?: unknown[] };
	imageComponents?: unknown[];
	callRendererComponent?: { nativeBody?: unknown };
	resultRendererComponent?: { nativeBody?: unknown };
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

export function toolCompactPhase(toolName: string, args: unknown): CompactPhase | undefined {
	if (EXPLORE_TOOLS.has(toolName)) {
		if (toolName === "read") {
			const record = asRecord(args);
			const file = asString(record.path) || asString(record.file_path);
			// Check raw full path so >512-char directories never hide a SKILL.md filename.
			if (file && basename(file) === "SKILL.md") return undefined;
		}
		return "explore";
	}
	if (MUTATE_TOOLS.has(toolName)) return "mutate";
	if (EXEC_TOOLS.has(toolName)) return "exec";
	return undefined;
}

function hasToolResultWarningOrMedia(toolName: string, result: NonNullable<ToolInternals["result"]>): boolean {
	const details = asRecord(result.details);
	if (Boolean(asRecord(details.truncation).truncated)) return true;
	if (Boolean(asString(details.fullOutputPath))) return true;
	if (Boolean(asString(details.fullOutputError))) return true;
	if (Boolean(asString(details.imageUnsupportedByModel).trim())) return true;
	if (
		Array.isArray(result.content) &&
		result.content.some(item => item && typeof item === "object" && (item as { type?: unknown }).type === "image")
	) {
		return true;
	}
	if (
		toolName === "codemode" &&
		Array.isArray(details.calls) &&
		details.calls.some(call => call && typeof call === "object" && asString((call as Record<string, unknown>).status) === "error")
	) {
		return true;
	}
	return false;
}

function isBaseEligibleTool(component: Component): ToolExecutionComponent | undefined {
	if (!(component instanceof ToolExecutionComponent)) return undefined;
	const host = toolInternals(component);
	const toolName = host.toolName ?? "";
	if (!toolCompactPhase(toolName, host.args)) return undefined;
	if (host.isPartial || !host.result || host.result.isError || host.hideComponent) return undefined;
	if (host.imageComponents && host.imageComponents.length > 0) return undefined;
	if (hasToolResultWarningOrMedia(toolName, host.result)) return undefined;
	if (typeof host.getRenderShell === "function" && host.getRenderShell() !== "self") return undefined;
	if (host.callRendererComponent?.nativeBody || host.resultRendererComponent?.nativeBody) return undefined;
	return component;
}

export function isEligibleCompactTool(component: Component): boolean {
	const tool = isBaseEligibleTool(component);
	if (!tool) return false;
	return !toolInternals(tool).expanded;
}

function isThoughtCollapsed(
	component: Component,
	options: CompactGroupOptions,
): boolean {
	return component instanceof AssistantMessageComponent && options.isThoughtOnlyCollapsed(component);
}

interface CandidateRun {
	phase: CompactPhase;
	firstTool: ToolExecutionComponent;
	members: Component[];
	tools: ToolExecutionComponent[];
	thoughts: AssistantMessageComponent[];
	expanded: boolean;
	expandedState?: ExpandedGroupState;
}

export function computeCompactGroups(
	children: readonly Component[],
	options: CompactGroupOptions,
): { roles: Map<Component, CompactMemberRole>; groups: CompactGroup[] } {
	const roles = new Map<Component, CompactMemberRole>();
	const groups: CompactGroup[] = [];
	const memberToGroup = new Map<Component, CompactGroup>();

	let run: CandidateRun | undefined;
	let pendingThoughts: AssistantMessageComponent[] = [];

	const flushRun = () => {
		if (!run) return;
		if (run.tools.length >= 2) {
			const group: CompactGroup = {
				phase: run.phase,
				firstTool: run.firstTool,
				members: run.members,
				tools: run.tools,
				thoughts: run.thoughts,
				expanded: run.expanded,
				expandedState: run.expandedState,
			};
			groups.push(group);
			for (const member of group.members) memberToGroup.set(member, group);
		}
		run = undefined;
	};

	const startRun = (phase: CompactPhase, tool: ToolExecutionComponent, expandedState: ExpandedGroupState | undefined) => {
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
			phase,
			firstTool: tool,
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

		const baseTool = isBaseEligibleTool(child);
		if (baseTool) {
			const host = toolInternals(baseTool);
			const phase = toolCompactPhase(host.toolName ?? "", host.args)!;
			const isExpanded = Boolean(host.expanded);
			const toolExpandedState = options.getExpandedState(baseTool);

			if (run && run.phase === phase) {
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
				startRun(phase, baseTool, toolExpandedState);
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

	// Single forward O(N) pass to compute needsLeadSpacer and tight-thought roles.
	let lastVisible: Component | undefined;
	for (let i = 0; i < children.length; i++) {
		const child = children[i];
		if (options.isEmptyAssistant(child)) continue;
		const group = memberToGroup.get(child);
		if (group) {
			const isLeader = child === group.members[0];
			if (isLeader) {
				let needsLeadSpacer = true;
				if (lastVisible) {
					if (memberToGroup.has(lastVisible)) {
						needsLeadSpacer = false;
					} else if (lastVisible instanceof ToolExecutionComponent && !options.isFailedTool(lastVisible)) {
						needsLeadSpacer = false;
					} else if (isThoughtCollapsed(lastVisible, options)) {
						needsLeadSpacer = false;
					}
				}
				roles.set(child, { kind: "leader", group, needsLeadSpacer });
				lastVisible = child;
			} else {
				roles.set(child, { kind: "follower", group });
				if (group.expanded) lastVisible = child;
			}
			continue;
		}
		if (isThoughtCollapsed(child, options) && lastVisible) {
			if (memberToGroup.has(lastVisible) || (lastVisible instanceof ToolExecutionComponent && !options.isFailedTool(lastVisible))) {
				roles.set(child, { kind: "tight-thought" });
			}
		}
		lastVisible = child;
	}

	return { roles, groups };
}

function disambiguatePaths(rawPaths: string[]): { count: number; labels: string[] } {
	// Deduplicate strictly on exact raw strings (no 512-char truncation or trimming).
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawPaths) {
		if (!raw || seen.has(raw)) continue;
		seen.add(raw);
		unique.push(raw);
	}
	const parsed = unique.map(raw => {
		const clean = terminalText(raw);
		const base = basename(clean) || clean;
		const parent = basename(dirname(clean));
		const displayBase = singleLine(base) || singleLine(clean);
		const displayParent = parent && parent !== "." && parent !== sep ? singleLine(parent) : "";
		return { displayBase, displayParent, clean };
	});
	const baseCounts = new Map<string, number>();
	for (const entry of parsed) {
		if (!entry.displayBase) continue;
		baseCounts.set(entry.displayBase, (baseCounts.get(entry.displayBase) ?? 0) + 1);
	}
	const labels = parsed.map(entry => {
		if (!entry.displayBase) return singleLine(entry.clean);
		if ((baseCounts.get(entry.displayBase) ?? 0) <= 1) return entry.displayBase;
		return entry.displayParent ? singleLine(`${entry.displayParent}/${entry.displayBase}`) : entry.displayBase;
	});
	return { count: unique.length, labels };
}

function dedupeRawLabels(rawItems: string[]): string[] {
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawItems) {
		if (!raw || seen.has(raw)) continue;
		seen.add(raw);
		const label = singleLine(raw);
		if (label) unique.push(label);
	}
	return unique;
}

function rawTargetLabel(tool: ToolExecutionComponent): string {
	const host = toolInternals(tool);
	const args = asRecord(host.args);
	const name = host.toolName ?? "";
	const file = rawToolPath(tool, name === "ls");
	if (file) return file;
	if (SEARCH_TOOLS.has(name)) {
		const query = asString(args.pattern) || asString(args.query);
		if (query) return query;
		const glob = asString(args.glob);
		if (glob) return glob;
	}
	return "";
}

function toolExecSummary(tool: ToolExecutionComponent): string {
	const host = toolInternals(tool);
	const name = host.toolName ?? "";
	const args = asRecord(host.args);
	const explicit = toolStepSummary(name, args);
	if (explicit) return singleLine(explicit);
	if (name === "codemode") return "Code Mode";
	const cmd = asString(args.command);
	const first = cmd.slice(0, 128).trimStart().split(/\r?\n/, 1)[0];
	return singleLine(first) || "command";
}

function summarizeGroup(group: CompactGroup): {
	primary: string;
	detailItems: string[];
	maxDetailItems: number;
	added: number;
	removed: number;
	durationText: string;
} {
	const tools = group.tools;
	const count = tools.length;
	let added = 0;
	let removed = 0;
	let totalMs = 0;

	if (group.phase === "explore") {
		const allRead = tools.every(t => toolInternals(t).toolName === "read");
		const allLs = tools.every(t => toolInternals(t).toolName === "ls");
		const allSearch = tools.every(t => SEARCH_TOOLS.has(toolInternals(t).toolName ?? ""));

		let primary: string;
		let detailItems: string[];
		if (allRead) {
			const { count: uniqueCount, labels } = disambiguatePaths(tools.map(t => rawToolPath(t)).filter(Boolean));
			if (uniqueCount === 1) {
				primary = `Read ${labels[0]} (${count}×)`;
				detailItems = [];
			} else if (uniqueCount > 1) {
				primary = `Read ${uniqueCount} files`;
				detailItems = labels;
			} else {
				primary = `Read ${count} times`;
				detailItems = [];
			}
		} else if (allLs) {
			const { count: uniqueCount, labels } = disambiguatePaths(tools.map(t => rawToolPath(t, true)));
			if (uniqueCount === 1) {
				primary = `Listed ${labels[0]} (${count}×)`;
				detailItems = [];
			} else if (uniqueCount > 1) {
				primary = `Listed ${uniqueCount} directories`;
				detailItems = labels;
			} else {
				primary = `Listed ${count} times`;
				detailItems = [];
			}
		} else if (allSearch) {
			primary = `Searched ${count} times`;
			detailItems = dedupeRawLabels(tools.map(rawTargetLabel).filter(Boolean));
		} else {
			primary = `Explored ${count} steps`;
			const readPaths = tools
				.filter(t => toolInternals(t).toolName === "read")
				.map(t => rawToolPath(t))
				.filter(Boolean);
			detailItems = readPaths.length > 0
				? disambiguatePaths(readPaths).labels
				: disambiguatePaths(tools.map(rawTargetLabel).filter(Boolean)).labels;
		}
		return {
			primary: singleLine(primary),
			detailItems: detailItems.map(singleLine).filter(Boolean),
			maxDetailItems: 3,
			added,
			removed,
			durationText: "",
		};
	}

	if (group.phase === "mutate") {
		const allWrite = tools.every(t => toolInternals(t).toolName === "write");
		const verb = allWrite ? "Wrote" : "Edited";
		const rawPaths: string[] = [];
		for (const tool of tools) {
			const host = toolInternals(tool);
			const args = asRecord(host.args);
			const file = rawToolPath(tool);
			if (file) rawPaths.push(file);
			if (host.toolName === "write") {
				const content = asString(args.content);
				if (content) added += content.replace(/\r?\n$/, "").split(/\r?\n/).length;
			} else if (host.toolName === "edit") {
				const details = asRecord(host.result?.details);
				const diff = asString(details.diff);
				if (diff) {
					const changes = countDiffChanges(diff);
					added += changes.added;
					removed += changes.removed;
				}
			}
		}
		const { count: uniqueCount, labels } = disambiguatePaths(rawPaths);
		let primary: string;
		let detailItems: string[];
		if (uniqueCount === 1) {
			primary = `${verb} ${labels[0]} (${count}×)`;
			detailItems = [];
		} else if (uniqueCount > 1) {
			primary = `${verb} ${uniqueCount} files`;
			detailItems = labels;
		} else {
			primary = `${verb} ${count} files`;
			detailItems = [];
		}
		return {
			primary: singleLine(primary),
			detailItems: detailItems.map(singleLine).filter(Boolean),
			maxDetailItems: 3,
			added,
			removed,
			durationText: "",
		};
	}

	// "exec"
	const allCodemode = tools.every(t => toolInternals(t).toolName === "codemode");
	const summaries: string[] = [];
	for (const tool of tools) {
		const host = toolInternals(tool);
		const ms = host.result?.durationMs;
		if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) totalMs += ms;
		summaries.push(toolExecSummary(tool));
	}
	const primary = allCodemode
		? `Ran ${count} Code Mode scripts`
		: `Ran ${count} commands`;
	const durationText = totalMs >= 1000 ? ` · ${duration(totalMs)}` : "";
	return {
		primary: singleLine(primary),
		detailItems: summaries.map(singleLine).filter(Boolean),
		maxDetailItems: 2,
		added,
		removed,
		durationText,
	};
}

function formatDetailSlice(items: readonly string[], limit: number): string {
	if (limit <= 0 || items.length === 0) return "";
	const shown = items.slice(0, limit);
	const remaining = items.length - shown.length;
	return ` · ${shown.join(", ")}${remaining > 0 ? ` +${remaining}` : ""}`;
}

export function formatCompactGroupRow(
	group: CompactGroup,
	width: number,
	theme: Theme,
	expanded: boolean,
): string {
	if (width < 1) return "";
	const hasRail = width >= 12;
	const prefix = hasRail ? `  ${theme.fg("borderMuted", "│")} ` : "";
	const prefixWidth = hasRail ? 4 : 0;
	const room = Math.max(1, width - prefixWidth);
	const summary = summarizeGroup(group);

	if (expanded) {
		const glyph = theme.fg("dim", "▾ ");
		const body = `${glyph}${theme.fg("muted", summary.primary)}`;
		return prefix + truncateToWidth(body, room, "…");
	}

	const checkColor = group.phase === "mutate" ? "success" : "dim";
	const glyphPlain = "✓ ";
	const glyphStyled = theme.fg(checkColor, glyphPlain);
	const primaryStyled = theme.fg("muted", summary.primary);

	const diffPlain = `${summary.added > 0 ? ` +${summary.added}` : ""}${summary.removed > 0 ? ` -${summary.removed}` : ""}`;
	const diffStyled = `${summary.added > 0 ? theme.fg("toolDiffAdded", ` +${summary.added}`) : ""}${summary.removed > 0 ? theme.fg("toolDiffRemoved", ` -${summary.removed}`) : ""}`;
	const durationStyled = summary.durationText ? theme.fg("dim", summary.durationText) : "";

	const basePlainW = visibleWidth(glyphPlain + summary.primary);
	const diffW = diffPlain ? visibleWidth(diffPlain) : 0;
	const durW = summary.durationText ? visibleWidth(summary.durationText) : 0;

	const maxDetail = Math.min(summary.maxDetailItems, summary.detailItems.length);
	for (let k = maxDetail; k >= 1; k--) {
		const detailPlain = formatDetailSlice(summary.detailItems, k);
		const totalW = basePlainW + visibleWidth(detailPlain) + diffW + durW;
		if (totalW <= room) {
			return `${prefix}${glyphStyled}${primaryStyled}${theme.fg("dim", detailPlain)}${diffStyled}${durationStyled}`;
		}
	}

	// Without detail items: try with duration, then without duration.
	if (basePlainW + diffW + durW <= room) {
		return `${prefix}${glyphStyled}${primaryStyled}${diffStyled}${durationStyled}`;
	}
	if (basePlainW + diffW <= room) {
		return `${prefix}${glyphStyled}${primaryStyled}${diffStyled}`;
	}

	const fallback = `${glyphStyled}${primaryStyled}${diffStyled}`;
	return prefix + truncateToWidth(fallback, room, "…");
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
	private dirty = true;
	private inFrame = false;
	private lastChildrenRef?: readonly Component[];
	private lastChildrenLength = -1;
	private lastFirstChild?: Component;
	private lastLastChild?: Component;
	private cachedVersion = 0;
	private version = 1;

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

	markDirty(): void {
		this.dirty = true;
	}

	invalidate(): void {
		this.version++;
		this.dirty = true;
		this.lastChildrenRef = undefined;
	}

	clearExpandedGroups(): void {
		this.expandedByTool = new WeakMap();
		this.invalidate();
	}

	dispose(): void {
		this.planRoles.clear();
		this.expandedByTool = new WeakMap();
		this.dirty = true;
		this.inFrame = false;
		this.lastChildrenRef = undefined;
		this.lastChildrenLength = -1;
		this.lastFirstChild = undefined;
		this.lastLastChild = undefined;
	}

	private getFullOptions(): CompactGroupOptions {
		return {
			...this.options,
			getExpandedState: (tool) => this.expandedByTool.get(tool),
		};
	}

	private needsSync(children: readonly Component[]): boolean {
		return this.dirty ||
			this.cachedVersion !== this.version ||
			this.lastChildrenRef !== children ||
			this.lastChildrenLength !== children.length ||
			this.lastFirstChild !== children[0] ||
			this.lastLastChild !== children[children.length - 1];
	}

	sync(chat: { children: readonly Component[] }): void {
		const children = chat.children;
		if (!this.needsSync(children)) return;
		const { roles, groups } = computeCompactGroups(children, this.getFullOptions());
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
		this.dirty = false;
		this.cachedVersion = this.version;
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
		const hadSpacer = lines.length > 0 && lines[0] === "";
		const ownBody = hadSpacer ? lines.slice(1) : lines;
		const expandedRows: readonly string[] = needsLeadSpacer
			? ["", summaryLine, ...ownBody]
			: [summaryLine, ...ownBody];
		this.rowCaches.set(component, {
			width, expanded: true, needsLeadSpacer, themeName, colorMode, themeColors,
			group, summaryLine, collapsedRows: [], expandedOrigLines: lines,
			expandedHadSpacer: hadSpacer, expandedRows,
		});
		return expandedRows;
	}

	getExpandedLeaderSpacerInfo(component: Component): boolean {
		return this.rowCaches.get(component)?.expandedHadSpacer ?? false;
	}
}
