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

In interactive sessions, Slate turns the terminal title into a compact multi-tab status indicator that latches onto the current subtask across thinking turns and tool gaps:

- `●` active task or tool state (captures newline-terminated `# Summary:` / `// Summary:` comments early from streaming tool calls; waits for completion on `description` / `summary` fields; falls back to coarse built-in groups like `Exploring code`, `Editing files`, or `Running shell` when unannotated)
- `◇` thinking (keeps the latched task title visible while switching the glyph; before the first explicit summary arrives, may temporarily display a standalone bold thinking heading line when `hideThinkingBlock` is off, after filtering paths, filenames, URLs, flags, emails, assignments, and credentials)
- `◆` waiting on a confirmation, selection, or input dialog (shows only the dialog type: `Confirm`, `Select`, `Input`, or `Waiting`)
- `↻` compacting context
- `✓` / `✗` / `⊘` completed, failed or truncated (`✗ Error` / `✗ Truncated`), or interrupted outcome (kept until your next keypress or input, then restored to Pi's native title)

By default, titles lead with the state and subtask followed by the session name or directory (`● Build · pi-slate-ui`), keeping a 44-cell soft tab width (28-cell primary action budget with natural clause condensing on longer summaries) while letting wide titlebars expand up to 80 cells. Slate enforces dwell hysteresis so rapid tool churn never causes sub-second flashing while urgent states (`◆`, `✓`, `✗`, `⊘`) and initial task upgrades appear immediately. Slate does not read raw file paths, basenames, shell commands, user prompts, dialog text, or error details into the title and filters common credential patterns. Because arbitrary explicit summaries (`description`, `summary`, `# Summary:`, `// Summary:`) can still appear (for example, custom flags like `curl -u user:pass`), avoid putting sensitive information in summaries.

To disable Slate's title handling entirely, add this top-level setting to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`, then run `/reload`:

```json
{
  "terminalTitle": false
}
```

Or customize it with an object (all fields are optional):

```json
{
  "terminalTitle": {
    "enabled": true,
    "layout": "action-first",
    "persistOutcome": "all",
    "glyphs": "unicode"
  }
}
```

- `layout`: `"action-first"` (default), `"context-first"`, or `"action-only"`
- `persistOutcome`: `"all"` (default), `"attention"` (errors and interruptions only), or `"none"` (restore immediately)
- `glyphs`: `"unicode"` (default), `"attention"` (`◆` / `✗` / `⊘` only), or `"none"`

### Compact mode

Compact mode removes blank lines between consecutive successful tools, places `Worked for` directly below the reply, and shortens long fullscreen prompt previews to two lines. Failed commands keep the standard error preview and exit status. Press `Ctrl+O` to see the full output available to Pi.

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
