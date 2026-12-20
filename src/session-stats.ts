import type { Usage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionTokenStats } from "./appearance.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

// Pi 1.8's concrete SessionManager exposes this method outside the read-only extension interface.
function getEntryCount(sm: ReadonlySessionManager): number | undefined {
	if (!("getEntryCount" in sm) || typeof sm.getEntryCount !== "function") return undefined;
	const count: unknown = sm.getEntryCount();
	return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function addUsage(totals: SessionTokenStats, usage: Usage | undefined): void {
	if (!usage) return;
	if (Number.isFinite(usage.input)) totals.input += usage.input;
	if (Number.isFinite(usage.output)) totals.output += usage.output;
	if (Number.isFinite(usage.cacheRead)) totals.cacheRead += usage.cacheRead;
	if (Number.isFinite(usage.cacheWrite)) totals.cacheWrite += usage.cacheWrite;
	const totalCost = usage.cost?.total;
	if (Number.isFinite(totalCost)) totals.cost += totalCost;
}

function readSessionTokenStats(entries: readonly SessionEntry[]): SessionTokenStats {
	const stats: SessionTokenStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let latest: Usage | undefined;
	for (const entry of entries) {
		if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
			addUsage(stats, entry.usage);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			latest = entry.message.usage;
			addUsage(stats, latest);
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			addUsage(stats, entry.message.usage);
		}
	}
	// Totals span all branches. CH describes only the latest assistant, even on a failed turn.
	if (latest) {
		const promptTokens = (latest.input ?? 0) + (latest.cacheRead ?? 0) + (latest.cacheWrite ?? 0);
		if (promptTokens > 0 && Number.isFinite(promptTokens)) {
			stats.cacheHitRate = ((latest.cacheRead ?? 0) / promptTokens) * 100;
		}
	}
	return stats;
}

/** Keep the two lazy reads scoped to one footer instance and one session revision. */
export function createSessionStats(ctx: ExtensionContext) {
	let cache: {
		sessionId: string;
		leafId: string | null;
		entryCount: number;
		usage?: { model: ExtensionContext["model"]; contextWindow: number | undefined; value: ContextUsage | undefined };
		tokenStats?: SessionTokenStats;
	} | undefined;

	function getCache(sm: ReadonlySessionManager, entryCount: number) {
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		if (!cache || cache.sessionId !== sessionId || cache.leafId !== leafId || cache.entryCount !== entryCount) {
			cache = { sessionId, leafId, entryCount };
		}
		return cache;
	}

	function usage(): ContextUsage | undefined {
		const sm = ctx.sessionManager;
		const model = ctx.model;
		// A virtual selection can route to a different physical window without changing ctx.model.
		const count = model?.api === "pi-virtual" ? undefined : getEntryCount(sm);
		if (count === undefined) {
			if (cache) cache.usage = undefined;
			return ctx.getContextUsage();
		}
		const current = getCache(sm, count);
		const contextWindow = model?.contextWindow;
		if (!current.usage || current.usage.model !== model || current.usage.contextWindow !== contextWindow) {
			current.usage = { model, contextWindow, value: ctx.getContextUsage() };
		}
		return current.usage.value;
	}

	function tokenStats(): SessionTokenStats {
		const sm = ctx.sessionManager;
		let count = getEntryCount(sm);
		let entries: SessionEntry[] | undefined;
		if (count === undefined) {
			entries = sm.getEntries();
			count = entries.length;
		}
		const current = getCache(sm, count);
		return current.tokenStats ??= readSessionTokenStats(entries ?? sm.getEntries());
	}

	return { usage, tokenStats };
}
