import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { cachedContainerHeight, type ChildLinesLayout } from "../src/child-lines.ts";
import { collectUserPrompts } from "../src/sticky-prompt.ts";

test("Pi 1.11 sticky prompts account for nested containers without joining their lines", () => {
	initTheme();
	const width = 80;
	const user = new UserMessageComponent("question");
	const chat = new Container();
	chat.addChild(new Container());
	chat.addChild(user);
	const chatLayout: ChildLinesLayout = {
		width, children: [...chat.children], height: 5,
		entries: [
			{ kind: "nested", childLines: { height: 3 } },
			{ kind: "lines", lines: ["question", "continued"] },
		],
	};
	Object.assign(chat, { childLines: chatLayout });
	const doc = new Container();
	doc.addChild(new Text("header"));
	doc.addChild(chat);
	const rootLayout: ChildLinesLayout = {
		width, children: [...doc.children], height: 6,
		entries: [
			{ kind: "lines", lines: ["header"] },
			{ kind: "nested", childLines: chatLayout },
		],
	};
	Object.assign(doc, { childLines: rootLayout });

	assert.deepEqual(collectUserPrompts(doc, width)?.prompts, [
		{ component: user, startRow: 4, endRow: 6, lines: ["question", "continued"] },
	]);
	assert.equal(collectUserPrompts(doc, width - 1), undefined);
});

test("autocomplete reuses valid dock heights from both Pi layouts and rejects stale children", () => {
	const dock = new Container();
	dock.addChild(new Text("status"));
	const width = 80;
	const children = [...dock.children];
	const lines = ["status", "hints"];
	Object.assign(dock, { childLines: { width, children, lines, parts: [lines] } });
	assert.equal(cachedContainerHeight(dock, width), 2);
	Object.assign(dock, { childLines: { width, children, height: 2, entries: [{ kind: "lines", lines }] } });
	assert.equal(cachedContainerHeight(dock, width), 2);
	assert.equal(cachedContainerHeight(dock, width - 1), undefined);
	dock.children[0] = new Text("new status");
	assert.equal(cachedContainerHeight(dock, width), undefined);
});

test("an unfamiliar Pi layout disables the sticky overlay and lets the editor measure the dock", () => {
	const container = new Container();
	container.addChild(new Text("body"));
	Object.assign(container, { childLines: { width: 80, children: [...container.children] } });
	assert.equal(collectUserPrompts(container, 80), undefined);
	assert.equal(cachedContainerHeight(container, 80), undefined);
});
