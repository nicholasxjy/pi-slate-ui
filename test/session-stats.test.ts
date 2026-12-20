import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { AgentSession, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { createSessionStats } from "../src/session-stats.ts";

function usage(input: number, output = 0, cacheRead = 0, cacheWrite = 0, total = 0): Usage {
	return {
		input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	};
}

function assistant(usage: Usage, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return { ...fauxAssistantMessage([], { stopReason, timestamp: 1 }), usage };
}

function setup(sm = SessionManager.inMemory(undefined, { id: "first" })) {
	const model = fauxProvider({ api: "test", models: [{ id: "test", contextWindow: 2000 }] }).getModel();
	const source: Pick<ExtensionContext, "sessionManager" | "model" | "getContextUsage"> = {
		sessionManager: sm, model, getContextUsage: () => session.getContextUsage(),
	};
	const ctx = source as ExtensionContext;
	// Exercise Pi's real projection and compaction logic without starting an agent.
	const session: AgentSession = Object.create(AgentSession.prototype, {
		sessionManager: { value: sm },
		model: { get: () => ctx.model },
	});
	return { sm, ctx, model, ...createSessionStats(ctx) };
}

test("footer reads are lazy and repeated reads skip Pi projections, branches and entry copies", t => {
	const sm = SessionManager.inMemory();
	sm.appendMessage(assistant(usage(100)));
	const projections = t.mock.method(sm, "buildSessionProjection").mock;
	const branches = t.mock.method(sm, "getBranch").mock;
	const entries = t.mock.method(sm, "getEntries").mock;
	const counts = () => [projections.callCount(), branches.callCount(), entries.callCount()];
	const stats = setup(sm);
	assert.deepEqual(counts(), [0, 0, 0]);
	const context = stats.usage();
	assert.equal(context?.tokens, 100);
	assert.deepEqual(counts(), [1, 1, 1]);
	const totals = stats.tokenStats();
	assert.equal(totals.input, 100);
	for (let i = 0; i < 10; i++) {
		assert.equal(stats.usage(), context);
		assert.equal(stats.tokenStats(), totals);
	}
	assert.deepEqual(counts(), [1, 1, 2]);
	const nextFooter = createSessionStats(stats.ctx);
	nextFooter.tokenStats();
	assert.deepEqual(counts(), [1, 1, 3]);
	nextFooter.usage();
	assert.deepEqual(counts(), [2, 2, 4]);
});

test("session, leaf and entry count each invalidate both reads independently", () => {
	const { sm, usage: context, tokenStats } = setup();
	const emptyContext = context();
	const emptyTotals = tokenStats();
	sm.newSession({ id: "second" });
	assert.notEqual(context(), emptyContext);
	assert.notEqual(tokenStats(), emptyTotals);

	const first = sm.appendMessage(assistant(usage(100)));
	const beforeAppend = context();
	assert.equal(beforeAppend?.tokens, 100);
	assert.equal(tokenStats().input, 100);
	const second = sm.appendMessage(assistant(usage(200)));
	sm.branch(first);
	assert.notEqual(context(), beforeAppend);
	assert.equal(context()?.tokens, 100);
	const totals = tokenStats();
	assert.equal(totals.input, 300);
	sm.branch(second);
	assert.equal(context()?.tokens, 200);
	assert.notEqual(tokenStats(), totals);
});

test("model identity and in-place window changes refresh context only, including undefined usage", t => {
	const { sm, ctx, model, usage: context, tokenStats } = setup();
	sm.appendMessage(assistant(usage(100)));
	const reads = t.mock.method(ctx, "getContextUsage").mock;
	const totals = tokenStats();
	assert.equal(context()?.percent, 5);
	const replacement = { ...model };
	ctx.model = replacement;
	assert.equal(context()?.percent, 5);
	assert.equal(reads.callCount(), 2);
	replacement.contextWindow = 1000;
	assert.equal(context()?.percent, 10);
	ctx.model = undefined;
	assert.equal(context(), undefined);
	assert.equal(context(), undefined);
	assert.equal(reads.callCount(), 4);
	assert.equal(tokenStats(), totals);
});

test("compaction makes context unknown until a new assistant response", () => {
	const { sm, usage: context } = setup();
	const id = sm.appendMessage(assistant(usage(100)));
	assert.equal(context()?.tokens, 100);
	sm.appendCompaction("summary", id, 100);
	const unknown = context();
	assert.deepEqual(unknown, { tokens: null, contextWindow: 2000, percent: null });
	assert.equal(context(), unknown);
	sm.appendMessage(assistant(usage(50)));
	assert.equal(context()?.tokens, 50);
});

test("pi-virtual follows the current physical route while retaining session totals", () => {
	const { ctx, model, usage: context, tokenStats } = setup();
	const totals = tokenStats();
	assert.equal(context()?.contextWindow, 2000);
	ctx.model = { ...model, api: "pi-virtual" };
	let contextWindow = 4000;
	ctx.getContextUsage = () => ({ tokens: 0, contextWindow, percent: 0 });
	assert.equal(context()?.contextWindow, 4000);
	contextWindow = 8000;
	assert.equal(context()?.contextWindow, 8000);
	assert.equal(tokenStats(), totals);
});

test("without getEntryCount context stays live and each totals read copies entries just once", t => {
	const { sm, ctx, usage: context, tokenStats } = setup();
	const id = sm.appendMessage(assistant(usage(100)));
	const entries = t.mock.method(sm, "getEntries").mock;
	ctx.sessionManager = {
		getSessionId: () => sm.getSessionId(), getLeafId: () => sm.getLeafId(), getEntries: () => sm.getEntries(),
	} as ExtensionContext["sessionManager"];
	const totals = tokenStats();
	assert.equal(tokenStats(), totals);
	assert.equal(entries.callCount(), 2);
	sm.appendMessage(assistant(usage(200)));
	sm.branch(id);
	assert.equal(tokenStats().input, 300);
	assert.equal(entries.callCount(), 3);
	const projections = t.mock.method(sm, "buildSessionProjection").mock;
	assert.equal(context()?.tokens, 100);
	assert.equal(context()?.tokens, 100);
	assert.equal(projections.callCount(), 2);
});

test("totals span branches, tools, usage and summaries while CH follows only the latest assistant", () => {
	const { sm, tokenStats } = setup();
	const first = sm.appendMessage(assistant(usage(20, 5, 0, 0, 1)));
	sm.appendMessage(assistant(usage(100, 10, 800, 100, 2)));
	sm.branchWithSummary(first, "branch", undefined, false, usage(1, 2, 3, 4, 3));
	sm.appendUsage("cache_warm", "openai", "test", usage(1, 2, 3, 4, 4));
	sm.appendMessage({
		role: "toolResult", toolName: "test", toolCallId: "1", content: [], isError: false,
		usage: usage(1, 2, 3, 4, 5), timestamp: 2,
	});
	sm.appendCompaction("compact", null, 1000, undefined, false, usage(1, 2, 3, 4, 6));
	const totals = { input: 124, output: 23, cacheRead: 812, cacheWrite: 116, cost: 21 };
	assert.deepEqual(tokenStats(), { ...totals, cacheHitRate: 80 });
	sm.appendMessage(assistant(usage(0), "error"));
	assert.deepEqual(tokenStats(), totals);
	sm.appendMessage(assistant(usage(0, 0, 25, 75)));
	assert.equal(tokenStats().cacheHitRate, 25);
	sm.appendMessage(assistant(usage(10)));
	assert.equal(tokenStats().cacheHitRate, 0);
});
