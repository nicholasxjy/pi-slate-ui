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

Compact mode removes blank lines between consecutive successful tools, groups adjacent same-phase settled steps in fullscreen mode (`Read N files`, `Listed N directories`, `Searched N times`, `Explored N steps`, `Edited`/`Wrote`, and `Ran N commands`), folds adjacent collapsed thinking blocks into the group, and shortens long fullscreen prompt previews to two lines. Visible `Thought` and `Worked for` rows keep one blank line above and below, including when a group is expanded. Click a grouped row to expand it into individual steps, click any step (including the first tool or a folded thought) to inspect it while keeping the `▾` group header, or press `Ctrl+O` to break all groups globally and collapse them back on toggle. Independently expanded thoughts stay outside adjacent groups, and out-of-order parallel completions preserve already-open groups. Failed tools, streaming steps, result warnings and media (`truncation`, `fullOutputPath`, `fullOutputError`, failed Code Mode subcalls, images even when hidden), non-phase tools, `SKILL.md` reads, and native plugin UI always break groups and stay visible. Regular scrolling mode keeps tight one-line rows without retroactive grouping.

To enable compact mode, add a top-level `compact` setting to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`.

```json
{
  "compact": true
}
```

Or configure it with an object (all fields are optional):

```json
{
  "compact": {
    "enabled": true,
    "streamingPreview": true
  }
}
```

- Compact mode is off when `compact` is omitted. An object enables it unless you set `enabled` to `false`.
- `streamingPreview` defaults to `true`. Slate shows the header and at most one line of live output, status, or thinking. Set it to `false` to show only the header. File paths for saved output and truncation notices appear on completion or expansion. Native plugin views keep their own layout.

Use `/ui-compact` (`on`, `off`, or no argument to toggle) to switch compact mode live in the current session without `/reload`.

## Development

```sh
npm ci
npm run check
npm test
npm run test:design
```

The design and full interaction suites (`npm run test:pty` for the latter) use Python 3, `tmux`, Git, and Pi 1.8.0 or 1.11.0. Use `PI_BIN` to select the Pi executable and `SLATE_EXTENSION` to override the extension entry point. Run `npm run bench` for rendering benchmarks. [Design and architecture (Chinese)](./DESIGN.md)
