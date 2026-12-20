import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export default function titleLifecycle(pi) {
  let resolveSettled;
  pi.on("agent_settled", () => {
    resolveSettled?.();
    resolveSettled = undefined;
  });

  pi.on("session_start", async (event, ctx) => {
    if (existsSync("startup-confirm-only.flag") && (event.reason === "startup" || event.reason === "new")) {
      await ctx.ui.confirm("Check settings?", "Fixture", { timeout: 700 });
      return;
    }
    if (event.reason === "reload" && existsSync("reload-settled-error.flag")) {
      const settled = new Promise((resolve) => { resolveSettled = resolve; });
      pi.sendUserMessage("PTY title error");
      await settled;
      await delay(85);
      writeFileSync("reload-error.done", "");
      return;
    }
    if (event.reason !== "startup" || existsSync("skip-startup-title.flag")) return;
    if (existsSync("startup-thinking.flag")) {
      const thinking = new Promise((resolve) => {
        const unsubscribe = pi.on("message_update", event => {
          if (event.assistantMessageEvent.type !== "thinking_delta") return;
          unsubscribe();
          resolve();
        });
      });
      pi.sendUserMessage("PTY title thinking");
      await thinking;
      // Keep session_start pending past the first (and only) thinking delta.
      await delay(250);
      writeFileSync("startup-thinking.ready", "");
      return;
    }
    if (existsSync("startup-settled-error.flag")) {
      const settled = new Promise((resolve) => { resolveSettled = resolve; });
      pi.sendUserMessage("PTY title error");
      await settled;
      writeFileSync("startup-error.done", "");
      return;
    }
    pi.sendUserMessage("PTY startup title");
    while (!existsSync("build.started")) await delay(20);
    // Allow the native startup write and Slate's coalesced title update to settle.
    setTimeout(() => writeFileSync("startup.done", ""), 200);
  });

  pi.on("before_agent_start", async () => {
    if (!existsSync("delay-before-agent-start.flag")) return;
    writeFileSync("before-agent-start.entered", "");
    while (!existsSync("delay-before-agent-start.release")) await delay(20);
  });

  pi.on("tool_execution_end", event => {
    // Check beyond the summary hold interval while the long sibling is gated.
    if (event.toolCallId === "") setTimeout(() => writeFileSync("short.finished", ""), 600);
  });

  pi.registerCommand("pty-title-confirm", {
    description: "Open a confirmation dialog for terminal title PTY testing",
    handler: async (_args, ctx) => {
      await ctx.ui.confirm("Allow deploy?", "secret-details");
    },
  });

  pi.registerCommand("pty-title-select", {
    description: "Open a select dialog for terminal title privacy testing",
    handler: async (_args, ctx) => {
      await ctx.ui.select("Run cat /tmp/test?", ["yes", "no"]);
    },
  });

  // Pi writes the native name before Slate shows Build. Delay only the
  // notification until the tool has ended and the summary is pending release.
  let releaseRename;
  pi.on("tool_execution_start", event => {
    if (event.toolCallId === "pty-rename") pi.setSessionName("Renamed");
  });
  pi.on("session_info_changed", () => {
    if (pi.getSessionName() === "Renamed") return new Promise(resolve => { releaseRename = resolve; });
  });
  pi.on("agent_end", async () => {
    if (!releaseRename) return;
    releaseRename();
    releaseRename = undefined;
    await new Promise(resolve => setImmediate(resolve));
    writeFileSync("rename.delivered", "");
  });
}
