# pi-slate-ui

An editorial terminal UI for Pi with a compact bottom statusline, foldable tool output and thinking, and dark and light themes that use your terminal background.

- The statusline shows your directory, Git changes, model, and context usage, with shortcuts when space allows.
- Running and failed tools stay visible. Completed tools fold into one-line summaries.
- Fullscreen mode includes a welcome menu and keeps the latest prompt in view on long turns. Regular mode preserves native scrollback.

## Install

Requires Git, Node.js 22.19.0 or newer, and Pi `>=1.8.0 <2`.

```sh
pi install git:github.com/nicholasxjy/pi-slate-ui
pi
```

Add `-l` to install for the current project only. From a local checkout, run `pi -e ./src/index.ts` to try the extension.

## Use

| Action | Command or shortcut |
| --- | --- |
| Choose a theme | `/ui-theme` opens the picker. Pass `dark`, `light`, or `auto` to switch directly. |
| Toggle compact output | `/ui-compact` toggles compact output stream mode. Pass `on` or `off` to set directly. |
| Open the skill browser | `/skills` |
| Expand tool output | `Ctrl+O` or click a tool row in fullscreen. |
| Toggle thinking | `Ctrl+T` |
| Launch with native scrollback | `pi --tui-mode regular` |

For persistent settings such as `theme` (`slate-dark`, `slate-light`, or `system`) and `tuiMode`, edit `~/.pi/agent/settings.json` or the project's `.pi/settings.json`. [Pi settings](https://docs.pi.dev/latest/settings)

### Skill arguments

For interactive skill invocations, Slate expands `$ARGUMENTS`, indexed arguments such as `$ARGUMENTS[0]`, and short forms such as `$0` in the model request. Indices start at zero. Short forms also apply inside shell examples and prices.

Pi saves the original prompt. When Slate expands a skill, it records the source entry ID and the affected text block indices in a versioned custom session entry. This lets Slate repeat the expansion on the same branch after a reload or resume, even if the skill file has moved or disappeared. Older messages without a record still require a loaded skill with the same name and path.

### Cache statistics

In fullscreen mode, `R` and `W` show cumulative cache reads and writes across the session. `CH` shows the share of input tokens read from cache for the latest assistant reply, including cache writes in the denominator. Slate hides `CH` when that reply has no reported input tokens.

### Terminal title

By default, Slate shows the current task or status followed by the session name or directory, with no leading icon. A tab might read `Build · pi-slate-ui` while a command runs and `Done · pi-slate-ui` when it finishes.

- Slate keeps the task visible during thinking and between tools. It picks up newline-terminated `# Summary:` or `// Summary:` comments as calls stream in and reads `description` and `summary` fields once complete. Unannotated tools use labels like `Exploring code`, `Editing files`, or `Running shell`.
- Before the first summary, Slate may show a standalone bold thinking heading if `hideThinkingBlock` is off. It filters paths, filenames, URLs, flags, emails, assignments, and credentials.
- Dialogs show only `Confirm`, `Select`, `Input`, or `Waiting`. Context compaction shows `Compacting`.
- `Done`, `Error`, `Truncated`, or `Interrupted` stays visible until your next input restores Pi's native title.

Slate aims for 44 terminal cells, shortening long task descriptions to 28 cells at a natural break when possible. The full title can use up to 80 cells. Slate limits rapid title changes while showing the first task, dialogs, and outcomes immediately.

Slate avoids copying raw file paths, shell commands, user prompts, dialog text, or error details into the title. Keep sensitive information out of explicit summaries because credential filters can miss custom formats such as `curl -u user:pass`.

To disable Slate's title handling entirely, add the following top-level setting to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`, then run `/reload`.

```json
{
  "terminalTitle": false
}
```

You can also customize individual settings. Each field is optional and the example shows the defaults.

```json
{
  "terminalTitle": {
    "enabled": true,
    "layout": "action-first",
    "persistOutcome": "all",
    "glyphs": "none"
  }
}
```

- `layout` accepts `"action-first"`, `"context-first"`, or `"action-only"`.
- `persistOutcome` accepts `"all"`, `"attention"` (errors, truncations, and interruptions only), or `"none"` (restore immediately).
- `glyphs` defaults to `"none"`. Set it to `"attention"` for prompts, errors, truncations, and interruptions (`◆`, `✗`, `⊘`) or `"unicode"` to also mark active tasks (`●`), thinking (`◇`), compaction (`↻`), and completion (`✓`).

### Compact mode

In fullscreen, compact mode places the tool summary directly below the prompt. A blank line separates the reply from the prompt or summary unless the terminal is shorter than 18 rows. Turns always have a blank line between them. The activity timer shares the editor’s top rule, so the editor stays in place when a turn starts or finishes. Regular mode keeps individual short rows to preserve terminal scrollback.

Consecutive tool and plugin calls share a row. A mixed group can look like `│ ✓ 2× Bash · 3× Code Mode · 3× Skills · 2× Call Subagent`. Categories stay in first-use order. A single call needs no multiplier. At 38 columns the same row reads `│ ✓ 2× Bash · 3× Code Mode · 2 more`. Click to see the two remaining categories and every step in execution order.

- Each Code Mode script counts once regardless of its internal calls. Only `subagent` launches count as Call Subagent. MCP calls and unrecognized plugins use the MCP and Other categories in mixed groups.
- Running and failed counts take priority when space is tight, as in `│ ▸ 1 running · ✗ 1 failed`. The failure count stays bold. Change totals keep their signs and use neutral ink until you expand the group.
- Groups count reads of `<name>/SKILL.md` separately from ordinary files, as in `Read 2 skills` or `Read 3 files · 1 skill`. Repeated reads of the same path count as one skill.
- Click a group to see the steps, then click a step for details. Click the `▾` header to close the group. `Ctrl+O` expands or collapses tool output, plugin records and the elapsed time for completed turns.
- Finished thinking folds into adjacent steps or stays hidden alongside the reply. Use `Ctrl+E` to inspect the latest thought or `Ctrl+T` to toggle thinking. In fullscreen, past user prompts longer than six wrapped lines fold to a six-line preview whether compact mode is on or off. Outside the compact fullscreen layout, short prompts stay visible in full even on narrow screens. The timestamp appears only when it fits on the first line.
- Multiline plugin text folds to a clickable preview. Standalone single failures, non-command failures, interruptions, truncation notices (including saved output paths), interactive controls, and images stay visible.

To enable compact mode, add a top-level `compact` setting to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`.

```json
{
  "compact": true
}
```

To also preview live output, use an object.

```json
{
  "compact": {
    "enabled": true,
    "streamingPreview": true
  }
}
```

- Compact mode is off when `compact` is omitted. An object enables it unless you set `enabled` to `false`.
- `streamingPreview` defaults to `false`. Set it to `true` to keep running tools separate. In fullscreen, plain output shares the title row when space allows. Longer titles, tool status and thinking can use one extra preview line. Click to see the full output. Native plugin controls keep their own layout.

Use `/ui-compact` (`on`, `off`, or no argument to toggle) to switch compact mode live in the current session without `/reload`.

## Development

```sh
npm ci
npm run check
npm test
npm run test:design
```

The design and full interaction suites (`npm run test:pty` for the latter) use Python 3, `tmux`, Git, and Pi 1.8.0 or 1.11.0. Use `PI_BIN` to select the Pi executable and `SLATE_EXTENSION` to override the extension entry point. [Design and architecture (Chinese)](./DESIGN.md)

### Rendering benchmarks

- `npm run bench` measures individual renderers, streaming updates and cached redraws.
- `node --experimental-strip-types test/bench-session.ts` replays four 100-column sessions with 100 or 400 completed reads in default and compact modes. Each replay covers 40 typed characters, 60 live shell updates and 20 redraws. The total sums the four median times after warmup, excluding fixture setup and terminal I/O.
- `python3 test/pty/bench_input.py` reports P50 and P95 from sending a key until the draft appears in the emulated PTY grid. It uses the pinned Pi executable by default and accepts `PI_BIN` and `SLATE_EXTENSION` overrides.

Compare runs with the same Node version, Pi version and machine. Keep PTY latency separate from renderer throughput.
