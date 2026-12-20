import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export default function titleLifecycle(pi) {
  pi.on("session_start", async () => {
    pi.sendUserMessage("PTY startup title");
    while (!existsSync("build.started")) await delay(20);
    // Allow the native startup write and Slate's coalesced title update to settle.
    setTimeout(() => writeFileSync("startup.done", ""), 200);
  });

  pi.on("tool_execution_end", event => {
    // Check beyond the summary hold interval while the long sibling is gated.
    if (event.toolCallId === "") setTimeout(() => writeFileSync("short.finished", ""), 600);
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
