import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const prompt = "PTY exercise 界中語";
const skillInvocation = /^<skill name="pty-skill" location="[^"\n]+\/pty-skill\/SKILL\.md">\n.*\bskill-source-marker\b.*\bskill-code-tail\b.*\n<\/skill>(?:\n\n(PTY skill request(?: native)?))?$/s;
const inlineSkillPrompt = "please use /pty-skill with (/pty-skill) and /pty-skill, here";
const slashProsePrompt = "Use (/pty-skill) and /pty-skill, and /unknown-skill here";
const skillRead = {
  type: "toolCall",
  id: "pty-skill-read",
  name: "read",
  arguments: { path: resolve("../agent/skills/pty-skill/SKILL.md") },
};

function textContent(message) {
  return typeof message?.content === "string"
    ? message.content
    : message?.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}
const script = [
  "// Summary: Read the nested fixture",
  "// pty-script-detail",
  'await tools.read({ path: "nested.txt" });',
  'return "pty-code-output";',
].join("\n");
const calls = [
  { type: "toolCall", id: "pty-read", name: "read", arguments: { path: "sample.txt" } },
  {
    type: "toolCall",
    id: "pty-silent-bash",
    name: "bash",
    arguments: { command: "# Summary: Run a silent command\ntrue" },
  },
  {
    type: "toolCall",
    id: "pty-literal-bash",
    name: "bash",
    arguments: { command: "# Summary: Print a literal placeholder\nprintf '%s\\n' '(no output)'" },
  },
  {
    type: "toolCall",
    id: "pty-bash",
    name: "bash",
    arguments: { command: "# Summary: Print the fixture output\nprintf '%s%s\\n' 'pty-bash-' 'output'" },
  },
  { type: "toolCall", id: "pty-code", name: "codemode", arguments: { code: script } },
];

const buildCall = {
  type: "toolCall", id: "pty-build", name: "bash",
  arguments: { command: "# Summary: Build\nsh pty-shell-wave.sh build 0" },
};
const parallelCalls = ["Long", "Short"].map(name => ({
  type: "toolCall", id: "", name: "bash",
  arguments: { command: `# Summary: ${name}\nsh pty-shell-wave.sh ${name} 0` },
}));
const titleCalls = [
  {
    type: "toolCall", id: "pty-title-shell", name: "bash",
    arguments: { command: "# Summary: 检查配置\nsh pty-shell-wave.sh shell 0" },
  },
  {
    type: "toolCall", id: "pty-title-code", name: "codemode",
    arguments: { code: 'await tools.bash({ command: "# Summary: Check nested output\\nsh pty-shell-wave.sh nested 0" });' },
  },
];

const transcriptPrompt = "PTY exercise plugin transcript";
const errorTurnPrompt = "PTY exercise edit and error";
const shellWaveFixtures = [0, 7].map((exitCode) => {
  const outcome = exitCode === 0 ? "ok" : "error";
  const id = `model-${outcome}`;
  return [`PTY shell wave ${outcome}`, [{
    type: "toolCall",
    id: `pty-wave-${id}`,
    name: "bash",
    arguments: { command: `sh pty-shell-wave.sh ${id} ${exitCode}`, timeout: 15 },
  }]];
});
const compactGroupPrompt = "PTY compact grouping";
const compactGroupCalls = [
  { type: "toolCall", id: "pty-cg-ls", name: "ls", arguments: { path: "." } },
  { type: "toolCall", id: "pty-cg-read-1", name: "read", arguments: { path: "sample.txt" } },
  { type: "toolCall", id: "pty-cg-grep", name: "grep", arguments: { pattern: "pty", path: "." } },
  { type: "toolCall", id: "pty-cg-read-2", name: "read", arguments: { path: "nested.txt" } },
  { type: "toolCall", id: "pty-cg-edit-1", name: "edit", arguments: { path: "sample.txt", oldText: "pty-read-output", newText: "pty-read-edited" } },
  { type: "toolCall", id: "pty-cg-edit-2", name: "edit", arguments: { path: "nested.txt", oldText: "pty-nested-output", newText: "pty-nested-edited\nextra" } },
  { type: "toolCall", id: "pty-cg-err", name: "bash", arguments: { command: "# Summary: Verify fail\necho cg-oops >&2; exit 2" } },
  { type: "toolCall", id: "pty-cg-read-3", name: "read", arguments: { path: "sample.txt" } },
  { ...skillRead, id: "pty-cg-skill" },
];

const releaseChecks = [
  ...["sample.txt", "nested.txt"].map(file => ({
    type: "toolCall", id: `pty-shell-${file}`, name: "bash",
    arguments: { command: `# Summary: Check ${file}\ntest -s ${file}` },
  })),
  ...["build", "test", "deploy"].map(step => ({
    type: "toolCall", id: `pty-code-${step}`, name: "codemode",
    arguments: { code: `// Summary: Check ${step}\nreturn "${step} ready";` },
  })),
  ...["build", "test", "deploy"].map(step => ({
    type: "toolCall", id: `pty-skill-${step}`, name: "read",
    arguments: { path: resolve(`../agent/skills/${step}/SKILL.md`) },
  })),
  ...["reviewer", "tester"].map(agent => ({
    type: "toolCall", id: `pty-subagent-${agent}`, name: "subagent",
    arguments: { agent, task: "Check release readiness" },
  })),
];

const errorTurnCalls = [
  {
    type: "toolCall",
    id: "pty-err-edit",
    name: "edit",
    arguments: { path: "sample.txt", oldText: "beta", newText: "beta-edited\ndelta" },
  },
  {
    type: "toolCall",
    id: "pty-err-bash",
    name: "bash",
    arguments: { command: "# Summary: Fail fixture command\necho oops >&2; exit 2" },
  },
];
const errorTurnMarkdown = [
  "# Heading One",
  "",
  "## Heading Two",
  "",
  "### Heading Three",
  "",
  "> Quote text",
  "",
  "- Bullet item [read **guide** `arg`](https://example.org) after link",
  "",
  "---",
  "",
  "```ts",
  "const x: number = 1; // limit",
  "```",
].join("\n");
const transcriptCalls = [
  {
    type: "toolCall",
    id: "pty-transcript-reference",
    name: "bash",
    arguments: { command: "# Summary: Print the transcript reference\nprintf '%s%s\\n' 'pty-transcript-' 'reference'" },
  },
  ...[true, false].map((padded) => ({
    type: "toolCall",
    id: `pty-transcript-${padded ? "padded" : "plain"}`,
    name: "pty_transcript",
    arguments: { padded },
  })),
];

const dialPrompt = "PTY exercise render hooks";
const dialFailurePrompt = "PTY exercise render failure";
const dialSuccessCalls = [
  { type: "toolCall", id: "pty-dial-success", name: "spindle_dial", arguments: { fail: false } },
];
const dialFailureCalls = [
  { type: "toolCall", id: "pty-dial-failure", name: "spindle_dial", arguments: { fail: true } },
  { type: "toolCall", id: "pty-stamp", name: "spindle_stamp", arguments: {} },
  { type: "toolCall", id: "pty-plain", name: "spindle_plain", arguments: {} },
];

const reasoningPrompt = "PTY exercise reasoning";
const reasoningCall = {
  type: "toolCall",
  id: "pty-reasoning-bash",
  name: "bash",
  arguments: { command: "# Summary: Print reasoning fixture output\nprintf '%s%s\\n' 'reasoning-tool-' 'output'" },
};
const reasoningStart = "fixture-source-marker";
const reasoningMarkdown = [
  "Thought prose **strong-word** *emphasis-word* `inline-code` [link-word](https://example.org) plain-after.",
  "",
  "## Thought heading",
  "",
  "- Thought item",
  "",
  // At 100 columns, the last character wraps after the five-column prefix and four-column margin.
  "w".repeat(91) + "x",
].join("\n");
const reasoningMiddle = [
  ...Array.from({ length: 24 }, (_, index) => `reasoning-${String(index + 1).padStart(2, "0")}`),
  "reasoning-mid",
].join(" ");
const reasoningTail = [
  ...Array.from({ length: 24 }, (_, index) => `reasoning-${index + 25}`),
  "reasoning-tail",
].join(" ");

async function waitForGate(path, signal) {
  while (true) {
    signal.throwIfAborted();
    try {
      await stat(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(20, undefined, { signal });
    }
  }
}

async function streamReasoning(stream, message, last, userText, signal) {
  const first = last?.role === "user" && userText === reasoningPrompt;
  const second = last?.role === "toolResult" && last.toolCallId === reasoningCall.id && !last.isError;
  const silent = last?.role === "user" && userText === "PTY silent reasoning";
  const cancelled = last?.role === "user" && userText === "PTY cancel reasoning";

  function push(type, contentIndex, fields = {}) {
    stream.push({ type, contentIndex, ...fields, partial: message });
  }

  try {
    if (!first && !second && !cancelled && !silent) throw new Error(`Unexpected fixture input: ${userText}`);
    stream.push({ type: "start", partial: message });
    const thinking = { type: "thinking", thinking: "" };
    message.content.push(thinking);
    push("thinking_start", 0);
    function appendThinking(delta) {
      thinking.thinking += delta;
      push("thinking_delta", 0, { delta });
    }

    const answer = { type: "text", text: "" };
    function startAnswer() {
      message.content.push(answer);
      push("text_start", 1);
    }
    if (first) {
      await waitForGate("start-preview", signal);
      appendThinking(reasoningStart);
      await waitForGate("continue-preview", signal);
      appendThinking(`\n\n${reasoningMarkdown}\n\n${reasoningMiddle}`);
      // A provider may open another output item before closing the reasoning item.
      startAnswer();
      await waitForGate("finish-preview", signal);
      appendThinking(` ${reasoningTail}`);
      await waitForGate("finish-thinking", signal);
    } else if (silent) {
      await waitForGate("finish-silent-thinking", signal);
    } else {
      appendThinking(second ? "reasoning-second" : "reasoning-cancelled");
      if (cancelled) await waitForGate("finish-cancelled-thinking", signal);
    }
    push("thinking_end", 0, { content: thinking.thinking });
    if (first) await waitForGate("start-answer", signal);
    else startAnswer();
    answer.text = first ? "reasoning-answer-start" : "reasoning-answer-finished";
    push("text_delta", 1, { delta: answer.text });
    if (first) {
      await waitForGate("finish-answer", signal);
      const delta = " **bold** reasoning-answer-tail";
      answer.text += delta;
      push("text_delta", 1, { delta });
    }
    push("text_end", 1, { content: answer.text });
    if (first) {
      message.stopReason = "toolUse";
      message.content.push({ ...reasoningCall, arguments: {} });
      push("toolcall_start", 2);
      message.content[2] = reasoningCall;
      push("toolcall_end", 2, { toolCall: reasoningCall });
    }
    stream.push({ type: "done", reason: message.stopReason, message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

const stickyStreamPrompt = "PTY sticky topbar";

async function streamStickyReply(stream, message, text, signal) {
  const block = { type: "text", text: "" };
  message.content.push(block);
  stream.push({ type: "text_start", contentIndex: 0, partial: message });
  const split = text.indexOf("\n\nsticky-topbar-line-46");
  function append(delta) {
    block.text += delta;
    stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
  }
  try {
    append(text.slice(0, split));
    await waitForGate("finish-topbar-stream", signal);
    append(text.slice(split));
    stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

const titleErrorPrompt = "PTY title error";
const titleThinkingPrompt = "PTY title thinking";
const titleStickyTaskPrompt = "PTY title sticky task";
const titleProjectHidePrompt = "PTY title project hide";
const titleHiddenResetPrompt = "PTY title hidden reset";
const titleStickyTaskCall = {
  type: "toolCall",
  id: "pty-sticky-task",
  name: "bash",
  arguments: { command: "# Summary: 检查终端标题状态机\necho sticky-ok" },
};
const titleTruncatedPrompt = "PTY title truncated";
const titleProviderAbortedPrompt = "PTY title provider aborted";
const titleCompactPrompt = "pty-prompt-compact-test";

async function streamTitleHiddenReset(stream, message, signal) {
  const block0 = { type: "thinking", thinking: "" };
  const block1 = { type: "thinking", thinking: "" };
  message.content.push(block0);
  stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
  try {
    const initial = "**Initial visible**\n";
    block0.thinking += initial;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: initial, partial: message });
    await waitForGate("hidden-reset-1.done", signal);

    const hidden0 = "**EXAMPLE_INTERLEAVED**\n\n";
    block0.thinking += hidden0;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: hidden0, partial: message });

    message.content.push(block1);
    stream.push({ type: "thinking_start", contentIndex: 1, partial: message });
    const hidden1 = "ordinary note\n";
    block1.thinking += hidden1;
    stream.push({ type: "thinking_delta", contentIndex: 1, delta: hidden1, partial: message });
    writeFileSync("hidden-reset-2.sent", "");
    await waitForGate("hidden-reset-2.done", signal);

    // Interleaved continuation on block 0 after unhide, followed by shrunk thinking_end
    // mirroring openai-responses-shared.js:581,660.
    const cont0 = "ordinary text\n";
    block0.thinking += cont0;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: cont0, partial: message });
    block0.thinking = "**Initial visible**\n**EXAMPLE_INTERLEAVED**";
    stream.push({ type: "thinking_end", contentIndex: 0, content: block0.thinking, partial: message });
    writeFileSync("hidden-reset-3.sent", "");
    await waitForGate("hidden-reset-3.done", signal);

    const safe1 = "**Safe recovered block 1**\n";
    block1.thinking += safe1;
    stream.push({ type: "thinking_delta", contentIndex: 1, delta: safe1, partial: message });
    await waitForGate("hidden-reset-4.done", signal);

    stream.push({ type: "thinking_end", contentIndex: 1, content: block1.thinking, partial: message });
    const answer = { type: "text", text: "PTY hidden reset finished" };
    message.content.push(answer);
    stream.push({ type: "text_start", contentIndex: 2, partial: message });
    stream.push({ type: "text_delta", contentIndex: 2, delta: answer.text, partial: message });
    stream.push({ type: "text_end", contentIndex: 2, content: answer.text, partial: message });
    message.stopReason = "stop";
    stream.push({ type: "done", reason: "stop", message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

async function streamTitleProjectHide(stream, message, signal) {
  const block = { type: "thinking", thinking: "" };
  message.content.push(block);
  stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
  try {
    const chunk1 = "**Locating title state**\n";
    block.thinking += chunk1;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: chunk1, partial: message });
    await waitForGate("project-hide-1.done", signal);

    const chunk2 = "**Reviewing cost plan**\nThe password is ";
    block.thinking += chunk2;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: chunk2, partial: message });
    writeFileSync("project-hide-2.sent", "");
    await waitForGate("project-hide-2.done", signal);

    const unsafe = [
      "**EXAMPLE_VALUE**",
      "**Inspecting src\\private\\secrets**",
      "**检查 \\\\内部服务器\\人事\\工资**",
      "**Inspecting [config.json]**",
      "**Reading .env.local**",
      "**Reviewing .env.production**",
      "**Checking config.json.**",
      "**Reviewing payroll.csv。**",
      "**Reading config.json，继续检查**",
      "",
    ].join("\n");
    block.thinking += unsafe;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: unsafe, partial: message });
    writeFileSync("project-hide-3.sent", "");
    await waitForGate("project-hide-3.done", signal);

    const chunk4 = "**Final visible step**\n";
    block.thinking += chunk4;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: chunk4, partial: message });
    await waitForGate("project-hide-4.done", signal);

    stream.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: message });
    const answer = { type: "text", text: "PTY project hide finished" };
    message.content.push(answer);
    stream.push({ type: "text_start", contentIndex: 1, partial: message });
    stream.push({ type: "text_delta", contentIndex: 1, delta: answer.text, partial: message });
    stream.push({ type: "text_end", contentIndex: 1, content: answer.text, partial: message });
    message.stopReason = "stop";
    stream.push({ type: "done", reason: "stop", message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

async function streamTitleStickyTask(stream, message, isSecondTurn, signal) {
  try {
    if (!isSecondTurn) {
      const block = { type: "thinking", thinking: "" };
      message.content.push(block);
      stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
      block.thinking = "**Locating title state**\n";
      stream.push({ type: "thinking_delta", contentIndex: 0, delta: block.thinking, partial: message });
      await waitForGate("sticky-think1.done", signal);
      stream.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: message });
      const contentIndex = message.content.length;
      message.content.push({ ...titleStickyTaskCall, arguments: {} });
      stream.push({ type: "toolcall_start", contentIndex, partial: message });
      message.content[contentIndex] = titleStickyTaskCall;
      stream.push({ type: "toolcall_end", contentIndex, toolCall: titleStickyTaskCall, partial: message });
      message.stopReason = "toolUse";
      stream.push({ type: "done", reason: "toolUse", message });
      return;
    }
    const block = { type: "thinking", thinking: "" };
    message.content.push(block);
    stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
    block.thinking = "**Checking src/terminal-title.ts**\n";
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: block.thinking, partial: message });
    await waitForGate("sticky-think2.done", signal);
    stream.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: message });
    const answer = { type: "text", text: "PTY sticky finished" };
    message.content.push(answer);
    stream.push({ type: "text_start", contentIndex: 1, partial: message });
    stream.push({ type: "text_delta", contentIndex: 1, delta: answer.text, partial: message });
    stream.push({ type: "text_end", contentIndex: 1, content: answer.text, partial: message });
    message.stopReason = "stop";
    stream.push({ type: "done", reason: "stop", message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

async function streamTitleThinking(stream, message, signal) {
  const block = { type: "thinking", thinking: "" };
  message.content.push(block);
  stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
  try {
    block.thinking = "Analyzing configuration";
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: block.thinking, partial: message });
    await waitForGate("title-thinking.done", signal);
    stream.push({ type: "thinking_end", contentIndex: 0, content: block.thinking, partial: message });
    const answer = { type: "text", text: "PTY fixture finished" };
    message.content.push(answer);
    stream.push({ type: "text_start", contentIndex: 1, partial: message });
    stream.push({ type: "text_delta", contentIndex: 1, delta: answer.text, partial: message });
    stream.push({ type: "text_end", contentIndex: 1, content: answer.text, partial: message });
    stream.push({ type: "done", reason: "stop", message });
  } catch (error) {
    message.stopReason = signal.aborted ? "aborted" : "error";
    message.errorMessage = error.message;
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
    stream.end();
  }
}

export default function (pi) {
  pi.registerCommand("pty-image", {
    description: "Send a fixture image as a user message",
    handler(args) {
      const image = { type: "image", mimeType: "image/png", data: readFileSync("prompt.png").toString("base64") };
      pi.sendUserMessage(args === "mixed"
        ? [{ type: "text", text: "pty-prompt-image-mixed" }, image, image]
        : [image]);
    },
  });
  pi.registerMarkdownTransformer((text, { messageType }) => messageType === "custom"
    ? text.replace("skill-source-marker", "**skill-transformed**")
    : text.replace("fixture-source-marker", "reasoning-begin"), { messageTypes: ["custom", "assistant-thinking"] });
  pi.registerProvider("pty-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    api: "pty-fixture-api",
    models: [
      { id: "pty-model", name: "PTY Model", reasoning: false },
      { id: "pty-reasoning", name: "PTY Reasoning", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ].map((model) => ({
      ...model,
      input: model.id === "pty-model" ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16384,
      maxTokens: 1024,
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const messages = context.messages.filter((message) => message.role !== "system");
      const last = messages.at(-1);
      const userText = textContent(last);
      const skill = last?.role === "user" ? skillInvocation.exec(userText) : null;
      const turn = last?.role === "user" ? messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1) : [];
      const inlineUsers = turn.filter((message) => message.role === "user").map(textContent);
      const inlineSkill = userText === inlineSkillPrompt && inlineUsers.length === 1;
      const skillResult = last?.role === "toolResult" && last.toolCallId === skillRead.id
        && !last.isError && userText.includes("skill-code-tail");
      if (skill) appendFileSync("skill-input.jsonl", JSON.stringify([userText]) + "\n");
      if (userText === "pty-prompt-skill-history") {
        const history = messages.filter(m => m.role === "user").map(textContent).filter(text => skillInvocation.test(text));
        appendFileSync("skill-input.jsonl", JSON.stringify(history) + "\n");
      }
      if (inlineUsers.includes(inlineSkillPrompt)) appendFileSync("skill-input.jsonl", JSON.stringify(inlineUsers) + "\n");
      const fixtureCalls = [
        ["PTY startup title", [buildCall]],
        ["PTY rename title", [{ ...buildCall, id: "pty-rename" }]],
        ["PTY parallel title", parallelCalls],
        ["PTY exercise title", titleCalls],
        [transcriptPrompt, transcriptCalls],
        [errorTurnPrompt, errorTurnCalls],
        [compactGroupPrompt, compactGroupCalls],
        ["请核对发布清单", releaseChecks],
        ...shellWaveFixtures,
        [dialPrompt, dialSuccessCalls],
        [dialFailurePrompt, dialFailureCalls],
        [prompt, calls],
      ];
      const [fixturePrompt, activeCalls] = fixtureCalls.find(([input, toolCalls]) => (
        input === userText || toolCalls.some(({ id }) => id === last?.toolCallId)
      )) ?? [prompt, calls];
      const index = activeCalls.findLastIndex((call) => call.id === last?.toolCallId);
      const expectedError = ["pty-dial-failure", "pty-err-bash", "pty-cg-err", "pty-wave-model-error"].includes(activeCalls[index]?.id);
      const validResult = last?.role === "toolResult" && index !== -1 && Boolean(last.isError) === expectedError;
      const call = inlineSkill ? skillRead : last?.role === "user" && userText === fixturePrompt
        ? activeCalls[0]
        : validResult ? activeCalls[index + 1] : undefined;
      const finished = validResult && index === activeCalls.length - 1;
      const stickyMatch = last?.role === "user" && userText.startsWith("PTY sticky ")
        ? userText.split("\n")[0].slice("PTY sticky ".length).trim()
        : undefined;
      const slashProse = last?.role === "user" && userText === slashProsePrompt;
      const skillReply = slashProse ? "PTY slash prose finished" : skillResult ? "PTY inline skill finished" : skill && (
        skill[1] === "PTY skill request" ? "PTY skill finished"
          : skill[1] ? "PTY skill finished native" : "PTY skill finished without arguments"
      );
      const regression = last?.role === "user" && (
        userText.match(/\bpty-prompt-(\S+)/)?.[1] ??
        (Array.isArray(last.content) && last.content.some((block) => block.type === "image") ? "image-only" : undefined)
      );
      if (regression) appendFileSync("prompt-input.jsonl", JSON.stringify(last.content) + "\n");
      const text = regression
        ? `PTY prompt received ${regression}`
        : stickyMatch
          ? Array.from({ length: 55 }, (_, i) => `sticky-${stickyMatch}-line-${String(i + 1).padStart(2, "0")}`).join("\n\n")
          : skillReply
            ? skillReply
            : finished && activeCalls === errorTurnCalls
              ? errorTurnMarkdown
              : finished && activeCalls === compactGroupCalls
                ? "PTY compact grouping finished"
                : finished && activeCalls === releaseChecks
                  ? "发布检查通过，可以部署。"
                  : finished
                    ? "PTY fixture finished"
                    : `Unexpected fixture input: ${userText}`;
      const message = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { ...model.cost, total: 0 },
        },
        timestamp: Date.now(),
        stopReason: call ? "toolUse" : "stop",
      };
      if (model.id === "pty-reasoning") {
        void streamReasoning(stream, message, last, userText, options.signal);
        return stream;
      }
      const systemText = context.messages
        .filter((m) => m.role === "system")
        .map(textContent)
        .join("\n");
      const isCompactSummary = String(context.systemPrompt ?? systemText).includes("context summarization assistant")
        || userText.includes("structured context checkpoint summary")
        || userText.includes("earlier context from an ongoing conversation");
      if (isCompactSummary) {
        if (existsSync("compact-wait.flag")) {
          writeFileSync("compact.started", "");
          void (async () => {
            try {
              await waitForGate("compact.release", options.signal);
              const summaryText = "## Summary\nCompacted fixture summary.";
              const block = { type: "text", text: summaryText };
              message.content.push(block);
              stream.push({ type: "start", partial: message });
              stream.push({ type: "text_start", contentIndex: 0, partial: message });
              stream.push({ type: "text_delta", contentIndex: 0, delta: summaryText, partial: message });
              stream.push({ type: "text_end", contentIndex: 0, content: summaryText, partial: message });
              stream.push({ type: "done", reason: "stop", message });
            } catch (error) {
              message.stopReason = options.signal.aborted ? "aborted" : "error";
              message.errorMessage = error.message;
              stream.push({ type: "error", reason: message.stopReason, error: message });
            } finally {
              stream.end();
            }
          })();
          return stream;
        }
        if (existsSync("compact-fail.flag")) {
          message.stopReason = "error";
          message.errorMessage = "compaction summary failed";
          stream.push({ type: "start", partial: message });
          stream.push({ type: "error", reason: "error", error: message });
          stream.end();
          return stream;
        }
        const summaryText = "## Summary\nCompacted fixture summary.";
        const block = { type: "text", text: summaryText };
        message.content.push(block);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: summaryText, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: summaryText, partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
        return stream;
      }
      if (last?.role === "user" && userText === titleErrorPrompt) {
        message.stopReason = "error";
        message.errorMessage = "fixture provider failure secret-token";
        stream.push({ type: "start", partial: message });
        stream.push({ type: "error", reason: "error", error: message });
        stream.end();
        return stream;
      }
      if (last?.role === "user" && userText === titleTruncatedPrompt) {
        const partial = "Partial truncated response";
        const block = { type: "text", text: partial };
        message.stopReason = "length";
        message.content.push(block);
        stream.push({ type: "start", partial: message });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: partial, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: partial, partial: message });
        stream.push({ type: "done", reason: "length", message });
        stream.end();
        return stream;
      }
      if (last?.role === "user" && userText === titleProviderAbortedPrompt) {
        message.stopReason = "aborted";
        message.errorMessage = "Request was aborted";
        stream.push({ type: "start", partial: message });
        stream.push({ type: "error", reason: "aborted", error: message });
        stream.end();
        return stream;
      }
      if (last?.role === "user" && userText === titleCompactPrompt) {
        message.usage = {
          input: 500,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 600,
          cost: { ...model.cost, total: 0 },
        };
      }
      if (last?.role === "user" && userText === titleThinkingPrompt) {
        stream.push({ type: "start", partial: message });
        void streamTitleThinking(stream, message, options.signal);
        return stream;
      }
      if (last?.role === "user" && userText === titleHiddenResetPrompt) {
        stream.push({ type: "start", partial: message });
        void streamTitleHiddenReset(stream, message, options.signal);
        return stream;
      }
      if (last?.role === "user" && userText === titleProjectHidePrompt) {
        stream.push({ type: "start", partial: message });
        void streamTitleProjectHide(stream, message, options.signal);
        return stream;
      }
      if (
        (last?.role === "user" && userText === titleStickyTaskPrompt)
        || (last?.role === "toolResult" && last.toolCallId === titleStickyTaskCall.id)
      ) {
        stream.push({ type: "start", partial: message });
        void streamTitleStickyTask(stream, message, last?.role === "toolResult", options.signal);
        return stream;
      }
      stream.push({ type: "start", partial: message });
      if (last?.role === "user" && userText === stickyStreamPrompt) {
        void streamStickyReply(stream, message, text, options.signal);
        return stream;
      }
      if (call) {
        if (activeCalls === compactGroupCalls && call.id === "pty-cg-ls") {
          const thinking = { type: "thinking", thinking: "cg-thought-marker inspecting fixture files" };
          message.content.push(thinking);
          stream.push({ type: "thinking_start", contentIndex: 0, partial: message });
          stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking, partial: message });
          stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial: message });
        }
        for (const toolCall of activeCalls === titleCalls || activeCalls === parallelCalls ? activeCalls : [call]) {
          const contentIndex = message.content.length;
          message.content.push({ ...toolCall, arguments: {} });
          stream.push({ type: "toolcall_start", contentIndex, partial: message });
          message.content[contentIndex] = toolCall;
          stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
        }
      } else {
        const block = { type: "text", text: "" };
        message.content.push(block);
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        block.text = text;
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
