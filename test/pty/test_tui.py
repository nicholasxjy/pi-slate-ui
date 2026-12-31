#!/usr/bin/env python3
"""Exercise the real Pi TUI inside an isolated tmux PTY."""

import argparse
import contextlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from miniterm import MiniTerm, assert_cells, display_width

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
EXTENSION = Path(os.environ.get("SLATE_EXTENSION", PROJECT / "src" / "index.ts")).resolve()
SLATE_THEMES = {
    palette: json.loads((PROJECT / "themes" / f"slate-{palette}.json").read_text(encoding="utf-8"))["colors"]
    for palette in ("dark", "light")
}
WIDE = 100
NARROW = 38
HEIGHT = 40
MODEL = "PTY Model · pty-fixture"
REASONING_MODEL = "PTY Reasoning · pty-fixture (xhigh)"
MODEL_OPTION = "pty-model [pty-fixture]"
WELCOME_OPTIONS = ("Resume session", "Select model", "Changelog", "Quit")
COMMAND_ROW = re.compile(r"^\s*(?:(▸)\s+)?(/[\w-]+)(?:\s{2,}|$)")
PROMPT = "PTY exercise 界中語"
FINISHED = "PTY fixture finished"
SESSION_NAME = "PTY saved session"
SCRIPT_DETAIL = "pty-script-detail"
REASONING_PROMPT = "PTY exercise reasoning"
LIVE_THOUGHT = "◇ Thinking…"
THOUGHT_DURATION = re.compile(r"◇ Thought · \d+\.\ds")
ANSWER_START = "reasoning-answer-start"
ANSWER_TAIL = "reasoning-answer-tail"
ANSWER_FINISHED = "reasoning-answer-finished"
REASONING_TOOL_OUTPUT = "reasoning-tool-output"
SKILL_NAME = "pty-skill"
SKILL_COMMAND = f"/{SKILL_NAME}"
SKILL_NATIVE_COMMAND = f"/skill:{SKILL_NAME}"
SKILL_REQUEST = "PTY skill request"
SKILL_INLINE_PREFIX = "please use "
SKILL_INLINE_SUFFIX = f" with ({SKILL_COMMAND}) and {SKILL_COMMAND}, here"
SKILL_INLINE = f"{SKILL_INLINE_PREFIX}{SKILL_COMMAND}{SKILL_INLINE_SUFFIX}"
SKILL_SLASH_PROSE = f"Use ({SKILL_COMMAND}) and {SKILL_COMMAND}, and /unknown-skill here"
SKILL_FINISHED = "PTY skill finished"
SKILL_DESCRIPTION = "Offline PTY skill fixture"
SKILL_PARAGRAPH = (
    "skill-source-marker starts a paragraph long enough to wrap at 38 columns, "
    "and confirms that the skill body reaches skill-paragraph-end."
)
SKILL_TAIL = "skill-code-tail"
STARTUP_ERROR = re.compile(
    r"failed to load extension|error loading extension|extension (?:issues|errors?)\b"
    r"|unexpected fixture input|rendered line exceeds terminal width|max(?:imum)? call stack size",
    re.IGNORECASE,
)


class PiTerminal:
    def __init__(
        self, root, pi, tmux, extension, *, mode="fullscreen", package=None,
        reasoning=False, skill=False, plugin_transcript=False, render_hooks=False,
        compact_tools=False, workspace_name="workspace", approve=False,
    ):
        self.root = root
        self.workspace = root / workspace_name
        self.pi = pi
        self.tmux = [tmux, "-S", str(root / "tmux.sock"), "-f", "/dev/null"]
        self.target = "pty:0.0"
        self.extension = extension
        self.mode = mode
        self.package = package
        self.reasoning = reasoning
        self.plugin_transcript = plugin_transcript
        self.render_hooks = render_hooks
        self.compact_tools = compact_tools
        self.approve = approve
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(root / "home"),
            "LC_ALL": "en_US.UTF-8",
            "SHELL": "/bin/sh",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
        }
        agent = root / "agent"
        for directory in (self.workspace, agent, root / "home", root / "sessions"):
            directory.mkdir()
        (self.workspace / "sample.txt").write_text("pty-read-output\n", encoding="utf-8")
        (self.workspace / "nested.txt").write_text("pty-nested-output\n", encoding="utf-8")
        self.skill_path = None
        if skill:
            self.skill_path = agent / "skills" / SKILL_NAME / "SKILL.md"
            self.skill_path.parent.mkdir(parents=True)
            self.skill_path.write_text(
                f"---\nname: {SKILL_NAME}\ndescription: {SKILL_DESCRIPTION}\n---\n\n"
                f"{SKILL_PARAGRAPH}\n\nTarget <$ARGUMENTS>\n\n```text\n{SKILL_TAIL}\n```\n",
                encoding="utf-8",
            )
            (self.skill_path.parent.parent / "other-skill.md").write_text(
                "---\nname: other-skill\ndescription: Unrelated skill for filtering\n---\n\nAn unrelated skill.\n",
                encoding="utf-8",
            )
        settings: dict[str, bool | int] = {"quietStartup": True}
        if mode == "fullscreen":
            settings["editorPaddingX"] = 3
        (agent / "settings.json").write_text(json.dumps(settings), encoding="utf-8")

    def run(self, *args, check=True):
        result = subprocess.run(
            [*self.tmux, *args], env=self.env, text=True, encoding="utf-8",
            capture_output=True, timeout=5,
        )
        if check and result.returncode:
            raise AssertionError(f"tmux {' '.join(args)}: {result.stderr.strip()}")
        return result.stdout

    def start(self):
        if self.package:
            subprocess.run(
                [self.pi, "--agent-dir", str(self.root / "agent"), "install", str(self.package)],
                cwd=self.workspace, env=self.env, check=True, capture_output=True, timeout=10,
            )
        self.run(
            "new-session", "-d", "-s", "pty", "-x", str(WIDE), "-y", str(HEIGHT),
            "-c", str(self.workspace), ";", "set-option", "remain-on-exit", "on",
            ";", "set-option", "-s", "extended-keys", "on",
            ";", "set-option", "-s", "extended-keys-format", "csi-u",
        )
        self.launch()

    def launch(self, *, fixture=True):
        entries = self.extension if isinstance(self.extension, tuple) else (self.extension,)
        extensions = [arg for entry in entries if entry for arg in ("-e", str(entry))]
        if not self.package:
            extensions.insert(0, "-ne")
        tools = ["read", "bash", "codemode"]
        if self.compact_tools:
            tools.extend(["ls", "grep", "edit", "subagent"])
        if fixture and (self.plugin_transcript or self.render_hooks):
            extensions += ["-e", str(HERE / "plugin-transcript.mjs")]
            tools.extend(["spindle_dial", "spindle_stamp", "spindle_plain"] if self.render_hooks else ["pty_transcript"])
        self.run(
            "respawn-pane", "-k", "-t", self.target, "--",
            self.pi, *extensions, "-e", str(HERE / "provider.mjs"),
            "-e", "builtin:codemode", "--tools", ",".join(tools),
            "--model", "pty-fixture/pty-reasoning" if self.reasoning else "pty-fixture/pty-model",
            "--thinking", "xhigh" if self.reasoning else "off",
            "--agent-dir", str(self.root / "agent"), "--session-dir", str(self.root / "sessions"),
            "--name", SESSION_NAME, "--offline",
            *([] if self.approve else ["--no-approve"]), "--no-mcp",
            *([] if self.skill_path else ["--no-skills"]),
            "--no-prompt-templates", "--no-context-files", "--tui-mode", self.mode,
        )

    def close(self):
        self.run("kill-server", check=False)

    def screen(self, *, styled=False):
        # tmux interprets VT control sequences and returns the active grid.
        flags = "-eNp" if styled else "-p"
        return self.run("capture-pane", flags, "-t", self.target)

    def title(self):
        return self.run("display-message", "-p", "-t", self.target, "#{pane_title}").strip()

    def key(self, *keys):
        self.run("send-keys", "-t", self.target, *keys)

    def type(self, text):
        self.run("send-keys", "-t", self.target, "-l", "--", text)

    def resize(self, width, height=HEIGHT):
        self.run("resize-window", "-t", self.target, "-x", str(width), "-y", str(height))

    def click(self, column, row):
        self.type(f"\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m")

    def wait(self, description, ready, *, timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            screen = self.screen()
            if error := STARTUP_ERROR.search(screen):
                raise AssertionError(f"Pi displayed {error.group()!r}\n{screen}")
            if self.run("display-message", "-p", "-t", self.target, "#{pane_dead}").strip() == "1":
                raise AssertionError(f"Pi exited while waiting for {description}\n{screen}")
            if ready(screen):
                return screen
            if time.monotonic() >= deadline:
                raise AssertionError(f"Timed out waiting for {description}\n{screen}")
            time.sleep(0.05)


@contextlib.contextmanager
def terminal(pi, tmux, extension, *, prepare=None, **options):
    with tempfile.TemporaryDirectory(prefix="slate-pty-", dir=Path("/tmp").resolve()) as tmp:
        term = PiTerminal(Path(tmp), pi, tmux, extension, **options)
        if prepare:
            prepare(term)
        try:
            term.start()
            yield term
        finally:
            term.close()


def is_hairline_rule(line, width):
    # Match SlateEditor horizontal hairline (`  ───...`), excluding command-menu count rules (`─12─`).
    # Rendered hairlines always have 2-cell left/right margins (`len(rstrip) == width - 2`), distinguishing
    # them from wider rules cropped at `width` during tmux resize before Pi redraws.
    stripped = line.rstrip()
    if width < 14 or not stripped.startswith("  ─") or re.search(r"─\d+─\s*$", stripped):
        return False
    return "────" in stripped and len(stripped) == width - 2


def composer_bounds(screen, width):
    lines = screen.splitlines()
    for bottom in range(len(lines) - 1, 1, -1):
        if not is_hairline_rule(lines[bottom], width):
            continue
        for top in range(bottom - 2, -1, -1):
            if not is_hairline_rule(lines[top], width):
                continue
            body = lines[top + 1:bottom]
            if any(re.search(r"^  [❯▎](?: |$)", row) for row in body) and not any(
                is_hairline_rule(row, width) for row in body
            ):
                return body, lines[bottom], top, bottom
            break
    return None


def composer(screen, width):
    bounds = composer_bounds(screen, width)
    return (bounds[0], bounds[1]) if bounds else None


def has_prompt(screen, width, text):
    frame = composer(screen, width)
    return bool(frame and any(re.search(rf"^  [❯▎]\s+{re.escape(text)}", row) for row in frame[0]))


def welcome_rows(screen):
    lines = screen.splitlines()
    for i in range(len(lines) - len(WELCOME_OPTIONS) + 1):
        if all(
            re.match(rf"^\s*(?:▸\s+)?{re.escape(label)}(?:\s{{2,}}\S|\s*$)", lines[i + k])
            for k, label in enumerate(WELCOME_OPTIONS)
        ):
            return list(range(i, i + len(WELCOME_OPTIONS)))
    return []


def welcome_menu(screen):
    lines = screen.splitlines()
    rows = welcome_rows(screen)
    return len(rows) == len(WELCOME_OPTIONS) and all(
        label in lines[row] for label, row in zip(WELCOME_OPTIONS, rows)
    )


def theme_color(palette, color, *, background=False):
    value = SLATE_THEMES[palette][color]
    red, green, blue = bytes.fromhex(value.removeprefix("#"))
    return f"{48 if background else 38};2;{red};{green};{blue}m"


def empty_composer(screen, width):
    frame = composer(screen, width)
    return bool(frame and any(re.fullmatch(r"  ❯\s*", row) for row in frame[0]))


def wait_for_welcome(term, width=WIDE):
    return term.wait("welcome menu and empty composer", lambda screen: (
        welcome_menu(screen) and empty_composer(screen, width)
    ))


def assert_statusline(term, screen, width=WIDE, *, expect_dir=True, expect_branch=None, expect_welcome=False):
    bounds = composer_bounds(screen, width)
    assert bounds, screen
    lines = screen.splitlines()
    bottom_idx = bounds[3]
    assert bottom_idx + 1 < len(lines), screen
    if bottom_idx + 2 < len(lines):
        row1 = lines[bottom_idx + 1].strip()
        row2 = lines[bottom_idx + 2].strip()
        if expect_dir:
            workspace = term.workspace.name
            assert workspace in row1, (workspace, row1, screen)
        if expect_branch:
            assert expect_branch in row1, (expect_branch, row1, screen)
        if expect_welcome:
            assert "Pi " in row1, (row1, screen)
    else:
        row2 = lines[bottom_idx + 1].strip()
    assert "PTY Model" in row2 or "PTY Reasoning" in row2 or "pty-model" in row2, (row2, screen)
    assert "%" in row2, (row2, screen)
    if width >= 60:
        assert "In:" in row2 and "Out:" in row2, (row2, screen)


def verify_welcome(term):
    screen = wait_for_welcome(term)
    assert_statusline(term, screen, expect_welcome=True)
    lines = screen.splitlines()
    menu = welcome_rows(screen)
    assert menu == list(range(menu[0], menu[0] + len(WELCOME_OPTIONS))), screen
    assert any("▎ Pi" in line for line in lines[:menu[0]]), screen
    rule_idx = next((idx for idx in range(menu[0] - 1, -1, -1) if re.fullmatch(r"\s*─{16,}\s*", lines[idx])), None)
    assert rule_idx is not None, screen
    assert any("Changelog" in line or "Shortcuts" in line for line in lines[menu[-1] + 1:]), screen
    assert composer_bounds(screen, WIDE) is not None, screen

    term.key("Down", "Down", "Up", "Enter")
    term.wait("Up returns to the Resume session action", lambda screen: "Resume Session" in screen)
    term.key("Escape")
    wait_for_welcome(term)
    term.key("Down", "Down", "Enter")
    term.wait("Down, Down, Enter opens Pi's model selector", lambda screen: MODEL_OPTION in screen)
    term.key("Escape")
    screen = wait_for_welcome(term)
    assert MODEL_OPTION not in screen, screen
    row = welcome_rows(screen)[1]
    term.click(screen.splitlines()[row].index("Select model") + 1, row + 1)
    term.wait("clicking Select model opens Pi's model selector", lambda screen: MODEL_OPTION in screen)
    term.key("Escape")
    wait_for_welcome(term)

    for width, height in ((NARROW, HEIGHT), (WIDE, 20), (NARROW, 20)):
        term.resize(width, height)
        screen = term.wait(f"responsive welcome at {width}x{height}", lambda screen, w=width, h=height: (
            len(screen.splitlines()) == h and welcome_menu(screen) and composer(screen, w)
        ))
        lines = screen.splitlines()
        menu = welcome_rows(screen)
        assert menu == list(range(menu[0], menu[0] + len(WELCOME_OPTIONS))), screen

    term.resize(NARROW, 8)
    short_screen = term.wait("overly short welcome leaves the input available and collapses Row 1", lambda screen: (
        len(screen.splitlines()) == 8 and empty_composer(screen, NARROW)
        and not welcome_rows(screen) and "Shortcuts" not in screen
    ))
    short_bounds = composer_bounds(short_screen, NARROW)
    assert short_bounds and short_bounds[3] == len(short_screen.splitlines()) - 2, short_screen
    assert "PTY Model" in short_screen.splitlines()[-1], short_screen
    term.resize(WIDE)
    wait_for_welcome(term)
    term.type("x")
    screen = term.wait("first draft character immediately switches to the session", lambda screen: (
        has_prompt(screen, WIDE, "x") and not welcome_rows(screen)
    ))
    assert_statusline(term, screen, WIDE)
    term.key("C-u")
    screen = term.wait("clearing the draft stays in the session", lambda screen: empty_composer(screen, WIDE))
    assert not welcome_rows(screen), screen
    assert_statusline(term, screen, WIDE)
    term.resize(60)
    screen = term.wait("60-column session composer", lambda screen: empty_composer(screen, 60))
    assert_statusline(term, screen, 60)
    term.type("a")
    screen = term.wait("60-column draft keeps statusline", lambda screen: has_prompt(screen, 60, "a"))
    assert_statusline(term, screen, 60)
    term.key("C-u")
    term.resize(WIDE)
    term.wait("wide session composer after narrow resize", lambda screen: empty_composer(screen, WIDE))
    print("PASS welcome layout, keyboard and mouse actions, and first-character dismissal")


def configure_welcome_remaps(term):
    agent = term.root / "agent"
    path = agent / "settings.json"
    settings = json.loads(path.read_text(encoding="utf-8"))
    settings["showHardwareCursor"] = True
    path.write_text(json.dumps(settings), encoding="utf-8")
    (agent / "keybindings.json").write_text(json.dumps({
        "tui.select.down": ["j", "down"],
        "tui.select.up": ["k", "up"],
        "tui.select.confirm": ["l", "enter"],
    }), encoding="utf-8")


def verify_welcome_remaps(term):
    def cursor_visible():
        return term.run("display-message", "-p", "-t", term.target, "#{cursor_flag}").strip() == "1"

    wait_for_welcome(term)
    term.wait("visible hardware cursor when the composer has focus", lambda s: (
        empty_composer(s, WIDE) and cursor_visible()
    ))
    term.key("Down")
    term.wait("welcome selection hides the hardware cursor", lambda s: (
        has_prompt(s, WIDE, "Ask anything…") and not cursor_visible()
    ))
    term.resize(24)
    term.wait("narrow welcome selection also hides the hardware cursor", lambda s: (
        "Resume session" in s and has_prompt(s, 24, "Ask anything…") and not cursor_visible()
    ))
    term.resize(24, 8)
    term.wait("hidden welcome menu releases the composer cursor", lambda s: (
        not welcome_rows(s) and empty_composer(s, 24) and cursor_visible()
    ))
    term.resize(24)
    term.wait("restored menu does not reclaim the cursor", lambda s: (
        "Resume session" in s and empty_composer(s, 24) and cursor_visible()
    ))
    term.key("Down")
    term.wait("navigation reselects the first visible action", lambda s: (
        "▸ Resume session" in s and not cursor_visible()
    ))
    term.key("Escape")
    term.resize(WIDE)
    term.wait("Escape restores the composer cursor", lambda s: (
        empty_composer(s, WIDE) and cursor_visible()
    ))

    for key in "jkl":
        term.type(key)
        term.wait(f"{key} starts a draft on the welcome screen", lambda s: (
            has_prompt(s, WIDE, key) and not welcome_rows(s) and cursor_visible()
        ))
        term.key("C-u")
        term.type("/new")
        term.key("Enter")
        wait_for_welcome(term)

    term.type("/")
    term.wait("explicit slash list selects /settings", lambda s: selected_command(s, "/settings"))
    for key, command in (("j", "/model"), ("k", "/settings"), ("j", "/model")):
        term.type(key)
        term.wait(f"{key} moves slash selection to {command}", lambda s: selected_command(s, command))
    term.type("l")
    term.wait("l confirms /model from the explicit slash list", lambda s: (
        MODEL_OPTION in s or (has_prompt(s, WIDE, "/model ") and not selected_command(s, "/model"))
    ))
    print("PASS welcome draft typing, hardware cursor visibility, and printable slash navigation", flush=True)


def is_sent_prompt(row, text):
    return re.fullmatch(rf"^  ▎ {re.escape(text)}\s+\d{{1,2}}:\d{{2}} [AP]M[│┃ ]*$", row) is not None


def verify_sticky_and_statusline(term):
    stream_prompt = "PTY sticky topbar"
    first, partial, last = (f"sticky-topbar-line-{number:02d}" for number in (1, 45, 55))
    latest = "Jump to latest message"

    def assert_sticky(screen):
        lines = screen.splitlines()
        assert is_sent_prompt(lines[0], stream_prompt), screen
        assert lines[1].rstrip("│┃ ").strip() == "▲", screen
        assert screen.count(f"▎ {stream_prompt}") == 1, screen

    def jump_to_bottom(screen):
        row, line = next((row, line) for row, line in enumerate(screen.splitlines(), 1) if latest in line)
        term.click(line.index(latest) + 1, row)
        return term.wait("restored the end of the transcript", lambda s: last in s and latest not in s)

    assert_statusline(term, wait_for_welcome(term), expect_welcome=True)
    term.type(stream_prompt)
    screen = term.wait("first input switches to the session", lambda s: (
        has_prompt(s, WIDE, stream_prompt) and not welcome_rows(s)
    ))
    assert_statusline(term, screen)
    term.key("Enter")
    screen = term.wait("long partial response is still streaming", lambda s: partial in s)
    assert last not in screen and "Worked for" not in screen, screen
    assert_statusline(term, screen)
    assert_sticky(screen)

    (term.workspace / "finish-topbar-stream").touch()
    screen = term.wait("long response finished at the bottom", lambda s: last in s and "Worked for" in s)
    assert_statusline(term, screen)
    assert_sticky(screen)

    term.type("\x1b[<64;10;10M" * 6)
    screen = term.wait("wheel scrolling reveals earlier output", lambda s: latest in s and last not in s)
    assert_statusline(term, screen)
    screen = jump_to_bottom(screen)
    assert_statusline(term, screen)
    assert_sticky(screen)

    term.resize(NARROW)
    screen = term.wait("narrow transcript still follows the end", lambda s: last in s and composer(s, NARROW))
    assert_statusline(term, screen, NARROW, expect_dir=False)
    assert_sticky(screen)
    term.click(10, 1)
    screen = term.wait("clicking the shifted sticky prompt reveals the start of the turn", lambda s: (
        first in s and last not in s
    ))
    assert_statusline(term, screen, NARROW, expect_dir=False)
    assert screen.count(f"▎ {stream_prompt}") == 1, screen

    term.resize(WIDE)
    screen = term.wait("wide composer and jump control", lambda s: latest in s and composer(s, WIDE))
    assert_statusline(term, jump_to_bottom(screen), WIDE)
    term.type("/new")
    term.key("Enter")
    screen = wait_for_welcome(term)
    assert_statusline(term, screen, expect_welcome=True)
    assert stream_prompt not in screen and last not in screen, screen
    print("PASS sticky prompt and adaptive statusline through streaming, wheel scrolling, narrow resize, sticky click and /new", flush=True)


def selected_command(screen, command):
    return any(
        match[1] and match[2] == command
        for line in screen.splitlines() if (match := COMMAND_ROW.match(line))
    )


def verify(term):
    term.type("/")
    screen = term.wait("framed command completion with /tree unselected", lambda screen: any(
        not match[1] and match[2] == "/tree"
        for line in screen.splitlines() if (match := COMMAND_ROW.match(line))
    ))
    lines = screen.splitlines()
    candidates = [index for index, line in enumerate(lines) if COMMAND_ROW.match(line)]
    top_rule = re.fullmatch(r"\s*─+(\d+)─\s*", lines[candidates[0] - 1])
    assert top_rule and int(top_rule[1]) > len(candidates), screen
    assert lines[candidates[0] - 1].rstrip().rindex(top_rule[1]) >= WIDE - 6, screen
    assert is_hairline_rule(lines[candidates[-1] + 1], WIDE), screen
    assert lines[candidates[-1] + 2].startswith("  ❯"), screen

    term.type("re")
    screen = term.wait("/resume selected and /tree unselected in the filtered commands", lambda screen: (
        selected_command(screen, "/resume") and "Reload keybindings" in screen and any(
            not match[1] and match[2] == "/tree"
            for line in screen.splitlines() if (match := COMMAND_ROW.match(line))
        )
    ))
    count = sum(bool(COMMAND_ROW.match(line)) for line in screen.splitlines())
    assert re.search(rf"(?m)^\s*─+{count}─\s*$", screen), screen
    term.key("Down")
    term.wait("Down selects the next command", lambda screen: selected_command(screen, "/reload"))
    term.key("Up")
    term.wait("Up selects the previous command", lambda screen: selected_command(screen, "/resume"))
    term.key("Escape")
    term.wait("Escape to close completion and keep the input", lambda screen: (
        has_prompt(screen, WIDE, "/re") and "Reload keybindings" not in screen
    ))
    term.key("C-u")
    term.type("/mod")
    term.wait("model slash completion", lambda screen: selected_command(screen, "/model"))
    term.key("Tab")
    term.wait("Tab inserts the command", lambda screen: has_prompt(screen, WIDE, "/model"))
    term.key("Enter")
    term.wait("Enter opens Pi's model selector", lambda screen: MODEL_OPTION in screen)
    term.key("Escape")
    term.wait("Escape returns to the wide composer", lambda screen: (
        composer(screen, WIDE) and MODEL_OPTION not in screen
    ))
    print("PASS command completion, selection count, Tab, Enter and Escape")

    term.resize(NARROW)
    screen = term.wait("38-column prompt frame", lambda screen: composer(screen, NARROW))
    assert_statusline(term, screen, NARROW, expect_dir=False)
    term.type("PTY exercise 界語")
    term.wait("CJK input at 38 columns", lambda screen: has_prompt(screen, NARROW, "PTY exercise 界語"))
    term.key("Left")
    term.type("中")
    term.wait("editing between CJK characters", lambda screen: has_prompt(screen, NARROW, PROMPT))
    term.resize(WIDE)
    term.wait("100-column prompt frame retains the draft", lambda screen: has_prompt(screen, WIDE, PROMPT))
    term.key("Enter")
    screen = term.wait("completed fixture turn", lambda screen: FINISHED in screen and composer(screen, WIDE))
    assert any(is_sent_prompt(row, PROMPT) for row in screen.splitlines()), screen
    print("PASS resize, CJK editing and transcript prompt")

    rows = screen.splitlines()
    read = next(index for index, row in enumerate(rows) if "Read sample.txt" in row)
    silent = next(index for index, row in enumerate(rows) if "Ran Run a silent command" in row)
    literal = next(index for index, row in enumerate(rows) if "Ran Print a literal placeholder" in row)
    bash = next(index for index, row in enumerate(rows) if "Ran Print the fixture output" in row)
    code = next(index for index, row in enumerate(rows) if "Code Mode · Read the nested fixture" in row)
    assert read < silent < literal < bash < code, screen
    assert rows[read].rstrip() == "  │ ✓ Read sample.txt", screen
    assert rows[silent].rstrip() == "  │ ✓ Ran Run a silent command", screen
    assert rows[literal].rstrip() == "  │ ✓ Ran Print a literal placeholder", screen
    assert rows[bash].rstrip() == "  │ ✓ Ran Print the fixture output", screen
    assert rows[code].startswith("  │ ✓ Code Mode · Read the nested fixture · 1 call"), screen
    assert silent == read + 2 and not rows[read + 1].strip(), screen
    assert literal == silent + 2 and not rows[silent + 1].strip(), screen
    assert bash == literal + 2 and not rows[literal + 1].strip(), screen
    assert code == bash + 2 and not rows[bash + 1].strip(), screen
    assert all(marker not in screen for marker in ("$ printf", "pty-bash-output", "pty-code-output", SCRIPT_DETAIL)), screen
    styled = term.screen(styled=True)
    assert_backgrounds(styled, {
        "  │ ✓ Ran Print the fixture output": None,
        "  │ ✓ Code Mode · Read the nested fixture · 1 call": None,
    })
    expanded_height = HEIGHT + 18
    term.resize(WIDE, expanded_height)
    term.wait("taller viewport for expanded tool rows", lambda screen: len(screen.splitlines()) == expanded_height)
    term.key("C-o")
    screen = term.wait("Ctrl+O exposes the code script, bash output, and read content", lambda screen: (
        "Read sample.txt" in screen and SCRIPT_DETAIL in screen and "pty-read-output" in screen
        and "pty-bash-output" in screen and "pty-code-output" in screen
    ))
    rows = screen.splitlines()
    read = next(index for index, row in enumerate(rows) if "Read sample.txt" in row)
    bash = next(index for index, row in enumerate(rows) if "Ran Print the fixture output" in row)
    code = next(index for index, row in enumerate(rows) if "Code Mode · Read the nested fixture" in row)
    rail = re.match(r"^( +│) ✓ Ran Print the fixture output", rows[bash])
    assert rail, screen
    gutter = rail[1] + " "
    assert [row.rstrip() for row in rows[read + 1:read + 3]] == [rail[1], gutter + "1  pty-read-output"], screen
    assert [row.rstrip() for row in rows[bash:bash + 5]] == [
        gutter + "✓ Ran Print the fixture output",
        gutter + "$ # Summary: Print the fixture output",
        gutter + r"printf '%s%s\n' 'pty-bash-' 'output'",
        rail[1],
        gutter + "pty-bash-output",
    ], screen
    code_body = "\n".join(row.rstrip() for row in rows[code + 1:])
    assert re.search(rf"(?m)^{re.escape(gutter)}✓\s+Read nested\.txt", code_body), screen
    assert f"\n{rail[1]}\n{gutter}pty-code-output\n" in code_body, screen
    expanded_styled = term.screen(styled=True)
    assert_tool_background(expanded_styled, "pty-read-output", "dark", WIDE)
    assert_tool_background(expanded_styled, "pty-bash-output", "dark", WIDE)
    assert_tool_background(expanded_styled, f"{gutter}pty-code-output", "dark", WIDE)
    term.key("C-o")
    term.wait("Ctrl+O folds the tool outputs again", lambda screen: (
        "Code Mode" in screen and SCRIPT_DETAIL not in screen
        and "pty-bash-output" not in screen and "pty-code-output" not in screen and FINISHED in screen
    ))
    term.resize(NARROW)
    term.wait("38-column transcript and prompt frame", lambda screen: (
        composer(screen, NARROW) and "Code Mode" in screen and FINISHED in screen
    ))
    term.resize(WIDE)
    term.wait("100-column transcript and prompt frame", lambda screen: (
        composer(screen, WIDE) and "Code Mode · Read the nested fixture · 1 call" in screen and FINISHED in screen
    ))
    print("PASS rendered read, bash and nested codemode status with Ctrl+O")

    term.type("/new")
    term.key("Enter")
    screen = wait_for_welcome(term)
    assert_statusline(term, screen, expect_welcome=True)
    assert FINISHED not in screen, screen
    term.key("Tab")
    term.wait("Tab opens file completion over the welcome menu", lambda s: "sample.txt" in s and "nested.txt" in s)
    term.key("Up", "Enter")
    term.wait("Up and Enter select a file while welcome is visible", lambda s: (
        has_prompt(s, WIDE, "sample.txt") or has_prompt(s, WIDE, "nested.txt")
    ))
    term.key("C-u")
    term.type("/resume")
    term.key("Enter")
    term.wait("/resume shows the saved session", lambda screen: "Resume Session" in screen and SESSION_NAME in screen)
    term.key("Enter")
    screen = term.wait("resuming restores the rendered transcript", lambda screen: (
        composer(screen, WIDE) and FINISHED in screen and "Resumed session" in screen
        and "Ran Print the fixture output" in screen and "Code Mode · Read the nested fixture · 1 call" in screen
    ))
    assert "pty-bash-output" not in screen and "pty-code-output" not in screen, screen
    screen = term.wait("restored turn duration", lambda screen: "Worked for" in screen)
    assert not welcome_rows(screen), screen
    assert_statusline(term, screen, WIDE)
    print("PASS /new restores welcome and /resume restores the transcript")


def verify_clipped_editor(term):
    term.wait("composer before clipped menu test", lambda screen: composer(screen, WIDE))
    term.type("/")
    term.wait("wide tree completion", lambda screen: any(
        match[2] == "/tree" for line in screen.splitlines() if (match := COMMAND_ROW.match(line))
    ))
    term.resize(WIDE, 8)
    screen = term.wait("visible command after vertical clipping", lambda screen: (
        len(screen.splitlines()) == 8 and composer(screen, WIDE)
        and any(COMMAND_ROW.match(row) for row in screen.splitlines())
    ))
    visible = [
        (index, line, match[2]) for index, line in enumerate(screen.splitlines(), 1)
        if (match := COMMAND_ROW.match(line))
    ]
    row, line, command = next((item for item in visible if item[2] == "/tree"), visible[-1])
    term.click(line.index(command) + 1, row)
    term.wait("mouse inserts the visible command into the clipped composer", lambda screen: (
        re.search(rf"(?m)^  ❯\s+{re.escape(command)}\s*$", screen)
    ))
    term.resize(WIDE)
    term.wait("wide composer after clipped completion", lambda screen: has_prompt(screen, WIDE, command))
    term.key("Escape", "C-u")
    term.type("स्त्र")
    term.wait("wide grapheme draft", lambda screen: has_prompt(screen, WIDE, "स्त्र"))
    term.resize(14)
    term.wait("14-column editor retains the draft", lambda screen: "स्त्र" in screen)
    term.resize(WIDE)
    term.wait("wide frame restores the same grapheme", lambda screen: has_prompt(screen, WIDE, "स्त्र"))
    term.key("C-u")
    print("PASS mouse after vertical clipping and draft after a 14-column resize")


def verify_short_command_menu(term):
    wait_for_welcome(term)
    term.resize(NARROW, 14)
    term.type("/")
    screen = term.wait("short narrow menu shows more than two complete choices", lambda s: (
        selected_command(s, "/settings") and "/tree" in s and composer(s, NARROW)
    ))
    lines = screen.splitlines()
    row = next(i for i, line in enumerate(lines) if "/tree" in line)
    term.click(lines[row].index("/tree") + 1, row + 1)
    term.wait("click selects the visible narrow command", lambda s: (
        has_prompt(s, NARROW, "/tree") and not selected_command(s, "/settings")
    ))
    term.key("Escape", "C-u")
    term.wait("clear narrow command", lambda s: empty_composer(s, NARROW))
    width = 70
    for height in (8, 10):
        term.resize(width, height)
        term.wait(f"empty composer at {width}x{height}", lambda s: (
            len(s.splitlines()) == height and empty_composer(s, width)
        ))
        for steps, command in enumerate(("/settings", "/model", "/tree")):
            term.type("/")
            term.wait(f"/settings selected at {width}x{height}", lambda s: (
                selected_command(s, "/settings")
            ))
            if steps:
                term.key(*(["Down"] * steps))
                term.wait(f"{command} selected at {width}x{height} before Tab", lambda s: (
                    selected_command(s, command)
                ))
            term.key("Tab")
            term.wait(f"Tab inserts visible {command} at {width}x{height}", lambda s: (
                has_prompt(s, width, command) and not selected_command(s, command)
            ))
            term.key("Escape", "C-u")
            term.wait("clear command draft", lambda s: empty_composer(s, width))
    print("PASS selected slash commands stay visible before Tab at 70x8 and 70x10", flush=True)


def verify_nine_column_draft(term):
    term.resize(WIDE)
    term.wait("wide composer before nine-column resize", lambda s: empty_composer(s, WIDE))
    draft = "中🙂"
    term.type(draft)
    term.wait("wide CJK and emoji draft with editorPaddingX=3", lambda s: has_prompt(s, WIDE, draft))
    term.resize(9, 18)
    term.wait("CJK and emoji stay visible at 9x18", lambda s: (
        len(s.splitlines()) == 18 and re.search(r"中\s*🙂", s)
    ))
    term.resize(WIDE)
    term.wait("wide composer restores the unchanged draft", lambda s: has_prompt(s, WIDE, draft))
    term.key("C-u")
    term.wait("clear CJK and emoji draft", lambda s: empty_composer(s, WIDE))
    print("PASS CJK and emoji draft stays visible through a nine-column resize", flush=True)


def verify_palette(term):
    dark = theme_color("dark", "muted")
    light = theme_color("light", "muted")
    assert dark != light, "Light and dark theme JSON files must have distinct muted colors"
    term.wait("default dark palette", lambda _screen: dark in term.screen(styled=True))
    (term.root / "agent" / "keybindings.json").write_text(
        json.dumps({"app.tools.expand": ["ctrl+e"]}), encoding="utf-8",
    )
    term.type("/reload")
    term.key("Enter")
    screen = term.wait("reload completed with dark palette", lambda screen: (
        "Reloaded keybindings" in screen and dark in term.screen(styled=True)
    ))
    assert_statusline(term, screen, WIDE)
    term.key("C-e")
    screen = term.wait("Ctrl+E expands the restored tools", lambda screen: (
        SCRIPT_DETAIL in screen and f"▎ {PROMPT}" in screen
    ))
    if "pty-read-output" not in screen:
        assert is_sent_prompt(screen.splitlines()[0], PROMPT), screen
        term.click(10, 1)
        term.wait("clicking sticky prompt reveals expanded read output", lambda screen: (
            "pty-read-output" in screen and SCRIPT_DETAIL in screen
        ))
    term.key("C-e")
    term.wait("Ctrl+E collapses the restored tools", lambda screen: (
        "Code Mode" in screen and SCRIPT_DETAIL not in screen
    ))
    def has_light_palette(_screen):
        styled = term.screen(styled=True)
        return light in styled and dark not in styled

    term.type("/ui-theme light")
    term.key("Enter")
    term.wait("light palette replaces dark palette", has_light_palette)
    term.type("/new")
    term.key("Enter")
    term.wait("new session retains light palette", lambda screen: (
        welcome_menu(screen) and "Reloaded keybindings" not in screen
        and composer(screen, WIDE) and has_light_palette(screen)
    ))

    def has_system_palette(_screen):
        styled = term.screen(styled=True)
        return light not in styled and dark not in styled

    term.type("/ui-theme auto")
    term.key("Enter")
    term.wait("auto mode switches to system theme without Slate colors", has_system_palette)
    saved_settings = json.loads((term.root / "agent" / "settings.json").read_text(encoding="utf-8"))
    assert saved_settings.get("theme") == "system", saved_settings
    term.type("/reload")
    term.key("Enter")
    term.wait("reload preserves system theme", lambda screen: (
        "Reloaded keybindings" in screen and has_system_palette(screen)
    ))
    print("PASS palettes and the reloaded Ctrl+E binding")


def live_thought_body(screen, width, mode):
    fullscreen = mode == "fullscreen"
    rail = "  │ " if fullscreen else "│ "
    rows = screen.splitlines()
    header = next((index for index, line in enumerate(rows) if LIVE_THOUGHT in line), None)
    assert header is not None, screen
    assert rows[header].rstrip() == (rail if fullscreen else "") + LIVE_THOUGHT, screen
    start = header + 1
    body = []
    for row in rows[start:]:
        if row.rstrip() == rail.rstrip():
            body.append("")
            continue
        if not row.startswith(rail):
            break
        assert len(row.rstrip()) <= width - (2 if fullscreen else 0), screen
        body.append(row[len(rail):].rstrip())
    assert ANSWER_START not in screen, screen
    return body


def live_preview(screen, width, mode, tail="reasoning-tail"):
    body = live_thought_body(screen, width, mode)
    assert len(body) == 4 and body[0] == "…", screen
    assert all(row.startswith("reasoning-") for row in body[1:]), screen
    assert body[-1].endswith(tail) and "reasoning-begin" not in screen, screen
    return body[1:]


def stream_thinking_preview(term):
    term.type(REASONING_PROMPT)
    term.key("Enter")
    screen = term.wait("thinking header before the first text delta", lambda s: LIVE_THOUGHT in s)
    assert not live_thought_body(screen, WIDE, term.mode), screen
    if term.mode == "fullscreen":
        bounds = composer_bounds(screen, WIDE)
        assert bounds and bounds[2] > 0, screen
        top = bounds[2]
        rows = screen.splitlines()
        assert re.fullmatch(r"  [·✢✳✶✻✽] Thinking… \d+(?:\.\d+)?s", rows[top - 1].rstrip()), screen
        assert rows[top].rstrip() == "  " + "─" * (WIDE - 4), screen

    (term.workspace / "start-preview").touch()
    screen = term.wait("first thinking delta", lambda s: LIVE_THOUGHT in s and "reasoning-begin" in s)
    assert live_thought_body(screen, WIDE, term.mode) == ["reasoning-begin"], screen

    (term.workspace / "continue-preview").touch()
    screen = term.wait("middle thinking delta", lambda s: LIVE_THOUGHT in s and "reasoning-mid" in s)
    live_preview(screen, WIDE, term.mode, "reasoning-mid")
    header_row = screen[:screen.index(LIVE_THOUGHT)].count("\n")
    assert "reasoning-tail" not in screen, screen

    (term.workspace / "finish-preview").touch()
    screen = term.wait("final thinking delta", lambda s: LIVE_THOUGHT in s and "reasoning-tail" in s)
    assert LIVE_THOUGHT in screen.splitlines()[header_row], screen
    assert "reasoning-mid" not in screen, screen
    return live_preview(screen, WIDE, term.mode)


def verify_live_preview_resize(term, wide_preview, height):
    term.resize(NARROW, 70)
    # tmux can crop the old wide frame before Pi handles SIGWINCH. Its tail may
    # still be visible on a separate line while the preceding word is cut off.
    screen = term.wait("live preview rewraps at narrow width", lambda s: (
        LIVE_THOUGHT in s and "reasoning-48" in s and "reasoning-tail" in s
        and (term.mode != "fullscreen" or composer_bounds(s, NARROW))
    ))
    narrow_body = live_preview(screen, NARROW, term.mode)
    assert len(narrow_body) == 3 and narrow_body[-1].endswith("reasoning-tail"), screen
    term.resize(WIDE, height)
    screen = term.wait("live preview returns to wide wrapping", lambda s: (
        LIVE_THOUGHT in s and wide_preview[-2] in s
    ))
    assert live_preview(screen, WIDE, term.mode) == wide_preview, screen
    print(f"PASS {term.mode} live preview rail, ellipsis and three wrapped lines across resizes", flush=True)


def verify_live_thought_toggle(term, wide_preview):
    def expand_live_thought():
        term.key("C-e")
        screen = term.wait("Ctrl+E expands live thinking to full Markdown", lambda s: (
            LIVE_THOUGHT in s and "reasoning-begin" in s and "reasoning-tail" in s
        ))
        body = live_thought_body(screen, WIDE, term.mode)
        assert body[0] == "reasoning-begin" and "…" not in body, screen
        text = "\n".join(body)
        assert all(marker in text for marker in (
            "Thought prose strong-word emphasis-word inline-code link-word", "plain-after.",
            "Thought heading", "Thought item", "reasoning-mid",
        )), screen
        assert body[-3:] == wide_preview, screen

    expand_live_thought()
    term.key("C-e")
    screen = term.wait("Ctrl+E returns live thinking to its preview", lambda s: (
        LIVE_THOUGHT in s and "reasoning-tail" in s and "reasoning-begin" not in s
    ))
    assert live_preview(screen, WIDE, term.mode) == wide_preview, screen
    expand_live_thought()


def assert_collapsed_thoughts(screen, *labels):
    assert [line.strip() for line in screen.splitlines() if "◇ Thought" in line] == list(labels), screen
    assert LIVE_THOUGHT not in screen and "Thought heading" not in screen, screen
    assert not re.search(r"reasoning-(?:begin|mid|tail|second|\d+)", screen), screen


def start_reasoning_answer(term):
    (term.workspace / "finish-thinking").touch()
    screen = term.wait("thought label immediately after thinking ends", lambda s: THOUGHT_DURATION.search(s))
    match = THOUGHT_DURATION.search(screen)
    assert match is not None, screen
    label = match[0]
    assert_collapsed_thoughts(screen, label)
    assert ANSWER_START not in screen, screen

    (term.workspace / "start-answer").touch()
    screen = term.wait("first answer delta after thinking ends", lambda s: ANSWER_START in s)
    assert_collapsed_thoughts(screen, label)
    assert screen.index(label) < screen.index(ANSWER_START), screen
    assert ANSWER_TAIL not in screen and "Worked for" not in screen, screen
    return label


def terminal_backgrounds(styled):
    # tmux uses incremental SGR, so a row can inherit the previous row's background.
    parts = re.split(r"\x1b\[([0-9;]*)m", styled)
    text = parts[0]
    backgrounds = [None] * len(text)
    background = None
    for codes, chunk in zip(parts[1::2], parts[2::2], strict=True):
        for code in re.findall(r"(?:38|48);(?:2;\d+;\d+;\d+|5;\d+)|\d+", codes or "0"):
            if code in ("0", "49"):
                background = None
            elif code.startswith("48;"):
                background = code + "m"
        text += chunk
        backgrounds.extend([background] * len(chunk))

    return text, backgrounds


def assert_backgrounds(styled, expected_colors):
    text, backgrounds = terminal_backgrounds(styled)
    for marker, expected in expected_colors.items():
        start = text.index(marker)
        assert set(backgrounds[start:start + len(marker)]) == {expected}, (marker, expected, styled)


def assert_tool_background(styled, marker, palette, width, *, railed=True):
    text, backgrounds = terminal_backgrounds(styled)
    start = text.index(marker)
    row_start = text.rfind("\n", 0, start) + 1
    row_end = text.index("\n", start)
    row = text[row_start:row_end]
    prefix = re.match(r"^  [│┃] " if railed else r"^  ", row)
    end_margin = 2
    assert prefix and len(row) == width, (marker, row, styled)
    fill = theme_color(palette, "toolPendingBg", background=True)
    expected = [None] * prefix.end() + [fill] * (width - prefix.end() - end_margin) + [None] * end_margin
    assert backgrounds[row_start:row_end] == expected, (marker, row, styled)


def assert_reasoning_backgrounds(styled, palette):
    assert_backgrounds(styled, {
        "◇ Thought ·": None,
        "reasoning-begin": None,
        ANSWER_START + " bold " + ANSWER_TAIL: None,
        "Ran Print reasoning fixture output": None,
        "Worked for": None,
    })


def new_then_resume(term, *, finished=ANSWER_FINISHED, before_resume=None):
    term.type("/new")
    term.key("Enter")
    if term.mode == "fullscreen":
        wait_for_welcome(term)
    else:
        term.wait("new regular session", lambda screen: "/ui-theme · /skills · /hotkeys" in screen and finished not in screen)
    if before_resume:
        before_resume()
    term.type("/resume")
    term.key("Enter")
    term.wait("resume lists the saved session", lambda screen: "Resume Session" in screen and SESSION_NAME in screen)
    term.key("Enter")
    return term.wait("resuming restores the transcript", lambda screen: (
        finished in screen and "Resumed session" in screen
        and (term.mode == "regular" or empty_composer(screen, WIDE))
    ))


def prepare_title(term):
    (term.workspace / "pty-shell-wave.sh").write_text(
        'touch "$1.started"\nwhile [ ! -f "$1.done" ]; do sleep 0.05; done\nexit "$2"\n', encoding="utf-8",
    )


def verify_titles(pi, tmux):
    lifecycle = HERE / "title-lifecycle.mjs"
    for entries in ((lifecycle, EXTENSION), (EXTENSION, lifecycle)):
        with terminal(pi, tmux, entries, prepare=prepare_title) as term:
            gate = term.workspace / "build.done"
            native = f"π - {SESSION_NAME} - workspace"
            expected_build = f"Build · {SESSION_NAME}"
            expected_done = f"Done · {SESSION_NAME}"
            term.wait(f"Build after startup with {entries[0].name} first", lambda s: (
                (term.workspace / "startup.done").exists() and empty_composer(s, WIDE)
            ))
            actual = term.title()
            assert actual == expected_build, f"{entries[0].name} first: expected {expected_build!r} after startup, got {actual!r}"
            gate.touch()
            term.wait("resting Done title after startup task", lambda s: FINISHED in s and term.title() == expected_done)
            # Any real keypress acknowledges the resting outcome and restores Pi's native title.
            term.key("a")
            term.wait("native title after acknowledging Done", lambda _: term.title() == native)
            term.key("BSpace")
            if entries[0] == lifecycle:
                gate.unlink()
                term.type("PTY rename title")
                term.key("Enter")
                term.wait("summary with live renamed anchor before delayed event", lambda _: term.title() == "Build · Renamed")
                gate.touch()
                term.wait("delayed rename settles with renamed anchor", lambda s: (
                    (term.workspace / "rename.delivered").exists() and s.count(FINISHED) == 2
                    and term.title() == "Done · Renamed"
                ))
                term.key("a")
                term.wait("latest native title after acknowledging rename", lambda _: term.title() == "π - Renamed - workspace")
                term.key("BSpace")
            else:
                term.type("PTY parallel title")
                term.key("Enter")
                term.wait("parallel empty IDs", lambda _: all(
                    (term.workspace / f"{name}.started").exists() for name in ("Long", "Short")
                ) and term.title() == f"Long · {SESSION_NAME}")
                (term.workspace / "Short.done").touch()
                term.wait("short tool completed", lambda _: (term.workspace / "short.finished").exists())
                actual = term.title()
                assert actual == f"Long · {SESSION_NAME}", f"expected Long after Short ended, got {actual!r}"
                (term.workspace / "Long.done").touch()
                term.wait("resting Done after parallel tools", lambda s: s.count(FINISHED) == 2 and term.title() == expected_done)
                term.key("a")
                term.wait("native title after acknowledging parallel tools", lambda _: term.title() == native)
    print("PASS startup title in both extension orders, delayed rename, acknowledgement and parallel empty IDs", flush=True)

    def prepare_thinking(term):
        (term.workspace / "startup-thinking.flag").touch()

    for entries in ((lifecycle, EXTENSION), (EXTENSION, lifecycle)):
        with terminal(pi, tmux, entries, prepare=prepare_thinking) as term:
            screen = term.wait(f"startup thinking with {entries[0].name} first", lambda s: (
                (term.workspace / "startup-thinking.ready").exists() and empty_composer(s, WIDE)
                and "Thinking…" in s and term.title() == f"Thinking · {SESSION_NAME}"
            ))
            elapsed = re.search(r"Thinking… [\d.]+s", screen).group()
            term.wait("startup thinking clock advances", lambda s: "Thinking…" in s and elapsed not in s)
            (term.workspace / "title-thinking.done").touch()
            term.wait("startup thinking settled", lambda s: (
                "Worked for" in s and term.title() == f"Done · {SESSION_NAME}"
            ))
            session, = (term.root / "sessions").glob("*.jsonl")
            records = [json.loads(line) for line in session.read_text(encoding="utf-8").splitlines()]
            timing, = (e["data"] for e in records if e.get("customType") == "pi-slate-ui:thinking-duration")
            assistant, = (e for e in records if e.get("message", {}).get("role") == "assistant")
            assert timing["id"] == assistant["id"] and timing["ms"]["0"] >= 200, timing
            screen = new_then_resume(term, finished=FINISHED)
            label, = THOUGHT_DURATION.findall(screen)
            assert abs(float(label.split()[-1][:-1]) * 1000 - timing["ms"]["0"]) <= 51, (label, timing)
    print("PASS startup thinking title, saved duration and resume in both extension orders", flush=True)
    for entries in ((lifecycle, EXTENSION), (EXTENSION, lifecycle)):
        def prepare_settled_error(term):
            prepare_title(term)
            (term.workspace / "startup-settled-error.flag").write_text("", encoding="utf-8")

        with terminal(pi, tmux, entries, prepare=prepare_settled_error) as term:
            native = f"π - {SESSION_NAME} - workspace"
            expected_error = f"Error · {SESSION_NAME}"
            term.wait(f"settled error after startup with {entries[0].name} first", lambda s: (
                (term.workspace / "startup-error.done").exists() and empty_composer(s, WIDE)
            ))
            actual = term.title()
            assert actual == expected_error, f"{entries[0].name} first: expected {expected_error!r}, got {actual!r}"
            term.type("/new")
            term.key("Enter")
            wait_for_welcome(term)
            assert term.title() == "π - workspace", f"expected 'π - workspace' after /new, got {term.title()!r}"
    print("PASS settled startup error preserved in both extension orders and cleared on /new", flush=True)
    for title_enabled in (True, False):
        def prepare_confirm_only(term, enabled=title_enabled):
            prepare_title(term)
            (term.workspace / "startup-confirm-only.flag").write_text("", encoding="utf-8")
            if not enabled:
                settings = term.root / "agent" / "settings.json"
                settings.write_text(json.dumps({**json.loads(settings.read_text()), "terminalTitle": False}), encoding="utf-8")

        with terminal(pi, tmux, (lifecycle, EXTENSION), prepare=prepare_confirm_only) as term:
            wait_for_welcome(term)
            term.type("/new")
            term.key("Enter")
            wait_for_welcome(term)
    print("PASS welcome menu preserved after early confirm dialog on startup and /new", flush=True)
    for entries in ((lifecycle, EXTENSION), (EXTENSION, lifecycle)):
        def prepare_reload_error(term):
            prepare_title(term)
            (term.workspace / "skip-startup-title.flag").write_text("", encoding="utf-8")
            (term.workspace / "reload-settled-error.flag").write_text("", encoding="utf-8")

        with terminal(pi, tmux, entries, prepare=prepare_reload_error) as term:
            native = f"π - {SESSION_NAME} - workspace"
            expected_error = f"Error · {SESSION_NAME}"
            wait_for_welcome(term)
            term.type("/reload")
            term.key("Enter")
            term.wait(f"reload settled error with {entries[0].name} first", lambda s: (
                (term.workspace / "reload-error.done").exists()
                and "Reloaded keybindings" in s and empty_composer(s, WIDE)
            ))
            assert term.title() == expected_error, f"{entries[0].name} first: expected {expected_error!r}, got {term.title()!r}"
            term.type("hello")
            term.wait("typing hello acknowledges reload-time Error", lambda _: term.title() == native)
    print("PASS reload-time settled error preserved and acknowledged in both extension orders", flush=True)
    with terminal(pi, tmux, (EXTENSION, lifecycle), prepare=prepare_title) as term:
        verify_compaction_titles(term)

    def prepare_unicode_title(term):
        prepare_title(term)
        settings = term.root / "agent" / "settings.json"
        settings.write_text(json.dumps({**json.loads(settings.read_text()), "terminalTitle": {"glyphs": "unicode"}}), encoding="utf-8")

    with terminal(pi, tmux, (lifecycle, EXTENSION), prepare=prepare_unicode_title) as term:
        verify_terminal_title(term)

    def prepare_regular_hide(term):
        (term.workspace / "skip-startup-title.flag").write_text("", encoding="utf-8")

    with terminal(pi, tmux, (lifecycle, EXTENSION), mode="regular", prepare=prepare_regular_hide) as term:
        term.wait("regular prompt ready", lambda s: "\n❯" in s and "PTY Model" in s)
        term.type("PTY title sticky task")
        term.key("Enter")
        term.wait("regular cold-start thinking heading", lambda _: term.title() == f"Locating title state · {SESSION_NAME}")
        term.key("C-t")
        term.wait("regular Ctrl+T hides thinking heading without new delta", lambda _: term.title() == f"Thinking · {SESSION_NAME}")
        term.key("C-t")
        (term.workspace / "sticky-think1.done").touch()
        term.wait("regular sticky summary after unhide", lambda s: (
            "Thinking…" in s and term.title() == f"检查终端标题状态机 · {SESSION_NAME}"
        ))
        (term.workspace / "sticky-think2.done").touch()
        term.wait("regular Done after sticky task", lambda s: "PTY sticky finished" in s and term.title() == f"Done · {SESSION_NAME}")
    print("PASS regular-mode live Ctrl+T thinking title hide without new delta", flush=True)
    for mode in ("fullscreen", "regular"):
        for project_override in (True, False):
            def prepare_project_hide(term, override=project_override):
                (term.workspace / "skip-startup-title.flag").write_text("", encoding="utf-8")
                if override:
                    agent_settings = term.root / "agent" / "settings.json"
                    data = json.loads(agent_settings.read_text(encoding="utf-8"))
                    data["defaultProjectTrust"] = "always"
                    agent_settings.write_text(json.dumps(data), encoding="utf-8")
                    proj_dir = term.workspace / ".pi"
                    proj_dir.mkdir(exist_ok=True)
                    (proj_dir / "settings.json").write_text(json.dumps({"hideThinkingBlock": False}), encoding="utf-8")

            label = f"{mode}/project={'on' if project_override else 'off'}"
            with terminal(pi, tmux, (lifecycle, EXTENSION), mode=mode, approve=project_override, prepare=prepare_project_hide) as term:
                if mode == "fullscreen":
                    wait_for_welcome(term)
                else:
                    term.wait(f"{label} prompt ready", lambda s: "\n❯" in s and "PTY Model" in s)
                term.type("PTY title project hide")
                term.key("Enter")
                term.wait(f"{label} initial thinking heading", lambda _: term.title() == f"Locating title state · {SESSION_NAME}")
                term.key("C-t")
                term.wait(f"{label} Ctrl+T hides thinking title", lambda _: term.title() == f"Thinking · {SESSION_NAME}")
                (term.workspace / "project-hide-1.done").touch()
                term.wait(f"{label} second thinking delta sent", lambda _: (term.workspace / "project-hide-2.sent").exists())
                time.sleep(0.35)
                assert term.title() == f"Thinking · {SESSION_NAME}", f"{label}: leaked hidden delta: {term.title()!r}"
                # Re-show thinking explicitly, then verify cross-hide inline bold and Round-3/4 privacy lines stay filtered.
                term.key("C-t")
                term.wait(f"{label} unhide thinking status", lambda s: "Thinking blocks: visible" in s)
                (term.workspace / "project-hide-2.done").touch()
                term.wait(f"{label} unsafe thinking lines sent", lambda _: (term.workspace / "project-hide-3.sent").exists())
                time.sleep(0.35)
                assert term.title() == f"Thinking · {SESSION_NAME}", f"{label}: leaked unsafe line: {term.title()!r}"
                (term.workspace / "project-hide-3.done").touch()
                term.wait(f"{label} final visible heading after unhide", lambda _: term.title() == f"Final visible step · {SESSION_NAME}")
                (term.workspace / "project-hide-4.done").touch()
                term.wait(f"{label} Done after project hide", lambda s: "PTY project hide finished" in s and term.title() == f"Done · {SESSION_NAME}")
    print("PASS fullscreen/regular x project-settings runtime hide, cross-hide inline bold, and dotfile/punct/Windows privacy", flush=True)
    for mode in ("fullscreen", "regular"):
        def prepare_hidden_reset(term):
            (term.workspace / "skip-startup-title.flag").write_text("", encoding="utf-8")

        with terminal(pi, tmux, (lifecycle, EXTENSION), mode=mode, prepare=prepare_hidden_reset) as term:
            osc_log = term.root / f"hidden-reset-{mode}.osc"
            term.run("pipe-pane", "-O", "-t", term.target, f"tee {osc_log} >/dev/null")
            if mode == "fullscreen":
                wait_for_welcome(term)
            else:
                term.wait(f"{mode} hidden reset prompt ready", lambda s: "\n❯" in s and "PTY Model" in s)
            term.type("PTY title hidden reset")
            term.key("Enter")
            term.wait(f"{mode} initial visible heading", lambda _: term.title() == f"Initial visible · {SESSION_NAME}")
            term.key("C-t")
            term.wait(f"{mode} Ctrl+T hides initial visible", lambda _: term.title() == f"Thinking · {SESSION_NAME}")
            (term.workspace / "hidden-reset-1.done").touch()
            term.wait(f"{mode} interleaved hidden chunks sent", lambda _: (term.workspace / "hidden-reset-2.sent").exists())
            term.key("C-t")
            term.wait(f"{mode} unhide thinking status", lambda s: "Thinking blocks: visible" in s)
            (term.workspace / "hidden-reset-2.done").touch()
            term.wait(f"{mode} interleaved continuation and shrunk end sent", lambda _: (term.workspace / "hidden-reset-3.sent").exists())
            time.sleep(0.35)
            assert term.title() == f"Thinking · {SESSION_NAME}", f"{mode}: leaked hidden content after interleave/shrink: {term.title()!r}"
            (term.workspace / "hidden-reset-3.done").touch()
            term.wait(f"{mode} safe recovered block 1", lambda _: term.title() == f"Safe recovered block 1 · {SESSION_NAME}")
            (term.workspace / "hidden-reset-4.done").touch()
            term.wait(f"{mode} Done after hidden reset", lambda s: "PTY hidden reset finished" in s and term.title() == f"Done · {SESSION_NAME}")
            raw = osc_log.read_bytes()
            titles = [m.group(1) for m in re.finditer(rb"\x1b\][012];([^\x07\x1b]*)", raw)]
            assert not any(b"EXAMPLE_INTERLEAVED" in t for t in titles), f"{mode}: OSC leaked EXAMPLE_INTERLEAVED: {titles!r}"
    print("PASS fullscreen/regular interleaved contentIndex and shrunk thinking_end privacy with safe recovery", flush=True)


def verify_compaction_titles(term):
    title = term.title
    native = f"π - {SESSION_NAME} - workspace"

    def submit(text):
        term.type(text)
        term.key("Enter")

    def acknowledge():
        term.key("a")
        term.wait("native title after acknowledgement", lambda _: title() == native)
        term.key("BSpace")

    term.wait("startup build running", lambda s: (term.workspace / "startup.done").exists() and empty_composer(s, WIDE))
    (term.workspace / "build.done").touch()
    term.wait("startup Done title", lambda s: FINISHED in s and title() == f"Done · {SESSION_NAME}")
    acknowledge()

    settings = term.root / "agent" / "settings.json"
    base_settings = json.loads(settings.read_text())
    settings.write_text(json.dumps({
        **base_settings,
        "compaction": {"enabled": True, "keepRecentTokens": 1, "reserveTokens": 16384},
    }), encoding="utf-8")
    submit("/reload")
    term.wait("reload with threshold compaction enabled", lambda s: (
        "Reloaded keybindings" in s and empty_composer(s, WIDE)
    ))

    # Post-turn threshold compaction cancelled via Escape -> Interrupted.
    submit("/new")
    wait_for_welcome(term)
    compact_wait = term.workspace / "compact-wait.flag"
    compact_fail = term.workspace / "compact-fail.flag"
    compact_wait.write_text("", encoding="utf-8")
    submit("pty-prompt-compact-test")
    term.wait("threshold compaction running", lambda _: (
        (term.workspace / "compact.started").exists() and title() == "Compacting · workspace"
    ))
    term.key("Escape")
    term.wait("cancelled threshold compaction persists Interrupted", lambda _: title() == "Interrupted · workspace")
    term.key("a")
    term.wait("native title after acknowledging cancelled compaction", lambda _: title() == "π - workspace")
    term.key("BSpace")

    # Post-turn threshold compaction summary failure -> Error.
    compact_wait.unlink()
    compact_fail.write_text("", encoding="utf-8")
    submit("/new")
    wait_for_welcome(term)
    submit("pty-prompt-compact-test")
    term.wait("failed threshold compaction persists Error", lambda _: title() == "Error · workspace")
    term.key("a")
    term.wait("native title after acknowledging failed compaction", lambda _: title() == "π - workspace")
    term.key("BSpace")

    # Pre-prompt threshold compaction before agent_start must not report premature Done/Error or linger Compacting.
    compact_fail.unlink()
    (term.workspace / "delay-before-agent-start.flag").write_text("", encoding="utf-8")
    submit("PTY title thinking")
    term.wait("pre-prompt compaction finished before agent_start", lambda _: (
        (term.workspace / "before-agent-start.entered").exists()
    ))
    assert title() == "π - workspace", f"expected native title before agent_start, got {title()!r}"
    (term.workspace / "delay-before-agent-start.release").touch()
    term.wait("thinking title after agent_start", lambda _: title() == "Thinking · workspace")
    (term.workspace / "title-thinking.done").touch()
    term.wait("Done after thinking completes", lambda _: title() == "Done · workspace")
    term.key("a")
    term.wait("native title after acknowledging thinking turn", lambda _: title() == "π - workspace")
    print("PASS post-turn and pre-prompt threshold compaction titles", flush=True)


def verify_terminal_title(term):
    title = term.title
    native = f"π - {SESSION_NAME} - workspace"

    def submit(text):
        term.type(text)
        term.key("Enter")

    def gate(name):
        return term.workspace / f"{name}.done"

    def acknowledge():
        term.key("a")
        term.wait("native title after acknowledgement", lambda _: title() == native)
        term.key("BSpace")

    # Wait for startup run from title-lifecycle.mjs to finish and clear its resting title.
    term.wait("startup build running", lambda s: (term.workspace / "startup.done").exists() and empty_composer(s, WIDE))
    gate("build").touch()
    term.wait("startup Done title", lambda s: FINISHED in s and title() == f"✓ Done · {SESSION_NAME}")
    acknowledge()

    submit("PTY exercise title")
    term.wait("parallel tools and a nested shell", lambda _: (
        (term.workspace / "nested.started").exists() and (term.workspace / "shell.started").exists()
        and title() == f"● 检查配置 · {SESSION_NAME}"
    ))
    gate("shell").touch()
    term.wait("nested summary when Code Mode has none", lambda _: title() == f"● Check nested output · {SESSION_NAME}")
    gate("nested").touch()
    term.wait("resting Done after completion", lambda s: s.count(FINISHED) == 2 and title() == f"✓ Done · {SESSION_NAME}")
    acknowledge()
    new_then_resume(term, finished=FINISHED)
    assert title() == native, title()

    # Thinking state (◇ Thinking · <session>)
    submit("PTY title thinking")
    term.wait("thinking title", lambda _: title() == f"◇ Thinking · {SESSION_NAME}")
    gate("title-thinking").touch()
    term.wait("Done after thinking", lambda _: title() == f"✓ Done · {SESSION_NAME}")
    acknowledge()

    # Sticky task: cold-start bold thinking heading -> Ctrl+T live hide (no new delta) -> fast bash summary stays latched & glyph switches on Turn 2 thinking.
    submit("PTY title sticky task")
    term.wait("cold-start thinking heading", lambda _: title() == f"◇ Locating title state · {SESSION_NAME}")
    term.key("C-t")
    term.wait("fullscreen Ctrl+T hides thinking heading without new delta", lambda _: title() == f"◇ Thinking · {SESSION_NAME}")
    term.key("C-t")
    gate("sticky-think1").touch()
    term.wait("latched Chinese task persists across Turn 2 thinking", lambda s: (
        "PTY sticky finished" not in s and title() == f"◇ 检查终端标题状态机 · {SESSION_NAME}"
    ))
    assert "terminal-title.ts" not in title(), title()
    gate("sticky-think2").touch()
    term.wait("Done after sticky task", lambda s: "PTY sticky finished" in s and title() == f"✓ Done · {SESSION_NAME}")
    acknowledge()

    # Blocked UI prompts show static kind labels only, never dialog text.
    submit("/pty-title-confirm")
    term.wait("blocked confirm title", lambda _: title() == f"◆ Confirm · {SESSION_NAME}")
    term.key("Escape")
    term.wait("native title after closing confirm prompt", lambda _: title() == native)

    submit("/pty-title-select")
    term.wait("blocked select title", lambda _: title() == f"◆ Select · {SESSION_NAME}")
    assert "Run cat" not in title() and "/tmp/test" not in title(), title()
    term.key("Escape")
    term.wait("native title after closing select prompt", lambda _: title() == native)

    # Provider error (✗ Error · <session>), never leaking raw error text.
    submit("PTY title error")
    term.wait("resting Error title", lambda _: title() == f"✗ Error · {SESSION_NAME}")
    acknowledge()

    # Truncated length stopReason (✗ Truncated · <session>).
    submit("PTY title truncated")
    term.wait("resting Truncated title", lambda _: title() == f"✗ Truncated · {SESSION_NAME}")
    acknowledge()

    # Provider-initiated aborted stopReason (⊘ Interrupted · <session>) when agent_settled.aborted is false.
    submit("PTY title provider aborted")
    term.wait("resting provider-aborted Interrupted title", lambda _: title() == f"⊘ Interrupted · {SESSION_NAME}")
    acknowledge()

    # Unannotated failing tool command stays safe fallback while running, then Done (assistant recovered).
    submit("PTY shell wave error")
    term.wait("safe fallback for an unannotated command", lambda _: title() == f"● Running shell · {SESSION_NAME}")
    gate("model-error").touch()
    term.wait("Done after tool failure turn", lambda s: "model-error" in s and title() == f"✓ Done · {SESSION_NAME}")
    acknowledge()

    # Escape cancellation persists ⊘ Interrupted until next real interaction.
    submit("PTY shell wave ok")
    term.wait("next command in the resumed session", lambda _: title() == f"● Running shell · {SESSION_NAME}")
    term.key("Escape")
    term.wait("resting Interrupted title after cancellation", lambda s: "Interrupted after" in s and title() == f"⊘ Interrupted · {SESSION_NAME}")
    acknowledge()

    settings = term.root / "agent" / "settings.json"
    base_settings = json.loads(settings.read_text())
    settings.write_text(json.dumps({**base_settings, "terminalTitle": False}), encoding="utf-8")
    submit("/reload")
    term.wait("reload with terminalTitle disabled", lambda s: (
        "Reloaded keybindings" in s and empty_composer(s, WIDE)
    ))
    # A pane snapshot alone would miss a title briefly written and then restored.
    output = term.root / "title-output"
    term.run("pipe-pane", "-O", "-t", term.target, f"tee {output} >/dev/null")
    submit(PROMPT)
    term.wait("tools finish with title disabled", lambda s: (
        "Read the nested fixture" in s and FINISHED in s.split("Read the nested fixture", 1)[1]
    ))
    term.wait("captured final PTY output", lambda _: output.exists() and FINISHED.encode() in output.read_bytes())
    assert not re.search(rb"\x1b\][012];", output.read_bytes()), "title written while disabled"
    assert title() == native, title()
    print("PASS terminal title summaries, privacy, thinking, blocked, truncated, aborted, compaction, error, resume, interruption and opt-out", flush=True)


def verify_skill_browser(term):
    # Leave room for the complete temporary path in the browser overlay.
    width = 140
    term.resize(width)
    term.type("/skills")
    term.key("Enter")
    term.wait("skill browser opens with both fixtures", lambda screen: "Esc close" in screen and "2 skills" in screen)
    term.key("Enter")
    term.wait("Enter opens the skill group", lambda screen: "other-skill" in screen and SKILL_NAME in screen)
    term.key("Down", "Down", "Enter")
    screen = term.wait("Enter opens the selected skill's details", lambda screen: str(term.skill_path) in screen)
    assert SKILL_DESCRIPTION in screen and SKILL_TAIL not in screen, screen
    term.key("Enter")
    term.wait("Enter collapses the selected skill's details", lambda screen: (
        "Esc close" in screen and SKILL_NAME in screen and str(term.skill_path) not in screen and SKILL_DESCRIPTION not in screen
    ))
    term.key("Escape")
    term.wait("Escape closes the skill browser", lambda screen: "Esc close" not in screen and str(term.skill_path) not in screen)

    term.type(f"/skills {SKILL_NAME}")
    term.key("Enter")
    screen = term.wait("/skills pty-skill opens filtered details", lambda screen: (
        f"search: {SKILL_NAME}" in screen and "1 skill" in screen and str(term.skill_path) in screen
    ))
    assert "other-skill" not in screen and SKILL_DESCRIPTION in screen and SKILL_TAIL not in screen, screen
    term.key("Escape")
    term.wait("Escape closes the filtered skill browser", lambda screen: "Esc close" not in screen and str(term.skill_path) not in screen)
    term.resize(WIDE)


def verify_skill(term):
    fullscreen = term.mode == "fullscreen"
    inputs = term.workspace / "skill-input.jsonl"
    expected_inputs = []

    def draft(screen, width, text=""):
        if fullscreen:
            return has_prompt(screen, width, text) if text else empty_composer(screen, width)
        return any(row.rstrip() == f"❯ {text}".rstrip() for row in screen.rstrip().splitlines()[-4:])

    def model_inputs():
        return [json.loads(line) for line in inputs.read_text(encoding="utf-8").splitlines()] if inputs.exists() else []

    def wait_for_selection():
        term.wait("partial skill name suggests the Slate alias", lambda screen: (
            selected_command(screen, SKILL_COMMAND) and SKILL_DESCRIPTION in screen
        ))

    def wait_for_completion(key):
        term.key(key)
        screen = term.wait(f"{key} fills the skill name in the draft", lambda screen: (
            draft(screen, WIDE, SKILL_COMMAND) and SKILL_DESCRIPTION not in screen
        ))
        assert model_inputs() == expected_inputs and SKILL_FINISHED not in screen, screen

    def wait_for_turn(answer, *, width=WIDE):
        return term.wait(f"settled turn for {answer}", lambda screen: (
            answer in screen and "Worked for" in screen.partition(answer)[2] and draft(screen, width)
        ))

    def terminal_grid(width=WIDE):
        styled = term.screen(styled=True).splitlines()
        grid = MiniTerm(cols=width, rows=len(styled))
        grid.feed("\r\n".join(styled).encode())
        return grid

    def assert_inline_colors(palette="dark"):
        grid = terminal_grid()
        _, col, cells = grid.find_span(SKILL_INLINE)
        skill_fg = SLATE_THEMES[palette]["customMessageLabel"]
        for token in (SKILL_COMMAND, f"({SKILL_COMMAND})", f"{SKILL_COMMAND},"):
            start = SKILL_INLINE.index(f" {token} ") + 1
            token_cells = cells[start:start + len(token)]
            if token == SKILL_COMMAND:
                assert_cells(token_cells, fg=skill_fg, label="inline skill command")
            else:
                assert all(cell[1] != skill_fg for cell in token_cells), (col + start, token_cells)

    def assert_prompt_band(screen, text, *, width=WIDE, palette="dark"):
        grid = terminal_grid(width)
        rows = [row for row, line in enumerate(grid.lines()) if is_sent_prompt(line, text)]
        assert len(rows) == 1, screen
        row, = rows
        line = grid.line_text(row)
        clock = re.search(r"\d{1,2}:\d{2} [AP]M$", line.rstrip())
        assert line.startswith(f"  ▎ {text}") and clock and clock.end() == width - 3, (line, width, screen)
        ref = SLATE_THEMES[palette]
        band_row = grid.grid[row]
        margins = band_row[:2] + band_row[-2:]
        assert all(cell[0] == " " and cell[2] is None for cell in margins), screen
        assert_cells(band_row[2:-2], bg=ref["userMessageBg"], label="skill prompt band")
        assert_cells(grid.grid[row][clock.start():clock.end()], fg=ref["dim"], bold=False, label="skill timestamp")
        return row, grid.grid[row]

    def assert_prompt(screen, arguments="", *, width=WIDE, palette="dark", click=False):
        expected = f"{SKILL_COMMAND} {arguments}".rstrip()
        row, cells = assert_prompt_band(screen, expected, width=width, palette=palette)
        assert_cells(cells[4:4 + len(SKILL_COMMAND)], fg=SLATE_THEMES[palette]["customMessageLabel"], label="skill command")
        assert not any(marker in screen for marker in (
            SKILL_NATIVE_COMMAND, "<skill", "skill-source-marker", "skill-transformed", SKILL_TAIL, "SKILL.md",
        )), screen
        if arguments:
            assert all(line.strip() != f"❯ {arguments}" for line in screen.splitlines()), screen
        if click:
            term.click(6, row + 1)

    def assert_after_key_or_click(arguments, *, palette="dark"):
        # A rendered draft confirms that Pi has processed the preceding Ctrl+O or click.
        probe = "pty draft after skill interaction"
        term.type(probe)
        screen = term.wait("composer responds after skill interaction", lambda screen: draft(screen, WIDE, probe))
        assert_prompt(screen, arguments, palette=palette)
        term.key("C-u")
        term.wait("skill interaction draft cleared", lambda screen: draft(screen, WIDE))

    def skill_block(arguments=""):
        return (
            f'<skill name="{SKILL_NAME}" location="{term.skill_path}">\n'
            f"References are relative to {term.skill_path.parent}.\n\n"
            f"{SKILL_PARAGRAPH}\n\nTarget <$ARGUMENTS>\n\n```text\n{SKILL_TAIL}\n```\n</skill>"
            + (f"\n\n{arguments}" if arguments else "")
        )

    def expanded_skill(arguments=""):
        return skill_block(arguments).replace("$ARGUMENTS", arguments)

    def saved_user_texts():
        texts = []
        for path in (term.root / "sessions").glob("*.jsonl"):
            for line in path.read_text(encoding="utf-8").splitlines():
                message = json.loads(line).get("message", {})
                if message.get("role") == "user":
                    texts.extend(block["text"] for block in message["content"] if block["type"] == "text")
        return texts

    if fullscreen:
        wait_for_welcome(term)
    else:
        term.wait("regular composer before skill invocation", lambda screen: MODEL in screen and draft(screen, WIDE))

    term.type("/pty-sk")
    wait_for_selection()
    wait_for_completion("Tab")
    term.type(SKILL_REQUEST)
    term.wait("completed skill draft has arguments", lambda screen: draft(screen, WIDE, f"{SKILL_COMMAND} {SKILL_REQUEST}"))
    term.key("Enter")
    expected_inputs.append([expanded_skill(SKILL_REQUEST)])
    screen = wait_for_turn(SKILL_FINISHED)
    assert model_inputs() == expected_inputs
    assert_prompt(screen, SKILL_REQUEST)
    term.key("C-o")
    assert_after_key_or_click(SKILL_REQUEST)
    assert_prompt(term.screen(), SKILL_REQUEST, click=True)
    assert_after_key_or_click(SKILL_REQUEST)

    term.type("/reload")
    term.key("Enter")
    term.wait("reloaded skill transcript", lambda screen: "Reloaded keybindings" in screen)
    assert_prompt(wait_for_turn(SKILL_FINISHED), SKILL_REQUEST)
    assert skill_block(SKILL_REQUEST) in saved_user_texts()
    new_then_resume(term, finished=SKILL_FINISHED)
    assert_prompt(wait_for_turn(SKILL_FINISHED), SKILL_REQUEST)
    term.key("C-o")
    assert_after_key_or_click(SKILL_REQUEST)
    assert_prompt(term.screen(), SKILL_REQUEST, click=True)
    assert_after_key_or_click(SKILL_REQUEST)
    term.type("/ui-theme light")
    term.key("Enter")
    light = theme_color("light", "userMessageBg", background=True)
    term.wait("replayed skill prompt uses the light palette", lambda _screen: light in term.screen(styled=True))
    assert_prompt(wait_for_turn(SKILL_FINISHED), SKILL_REQUEST, palette="light")

    term.type("/new")
    term.key("Enter")
    if fullscreen:
        wait_for_welcome(term)
    else:
        term.wait("new regular skill session", lambda screen: SKILL_FINISHED not in screen and draft(screen, WIDE))
    term.type("/pty-sk")
    wait_for_selection()
    wait_for_completion("Enter")
    term.key("C-u")
    term.wait("partial completion draft cleared", lambda screen: draft(screen, WIDE))
    term.type(SKILL_COMMAND)
    term.wait("fully typed skill command in the editor", lambda screen: SKILL_COMMAND in screen)
    term.key("Enter")
    expected_inputs.append([expanded_skill()])
    screen = wait_for_turn(f"{SKILL_FINISHED} without arguments")
    assert model_inputs() == expected_inputs
    assert_prompt(screen, palette="light")
    assert skill_block() in saved_user_texts()
    term.resize(NARROW)
    assert_prompt(wait_for_turn(SKILL_FINISHED, width=NARROW), width=NARROW, palette="light")
    term.resize(WIDE)
    term.wait("wide composer restored", lambda screen: (
        draft(screen, WIDE) and (fullscreen or any(MODEL in row and "ctrl+o tools" in row for row in screen.splitlines()))
    ))

    native_args = f"{SKILL_REQUEST} native"
    term.type(f"{SKILL_NATIVE_COMMAND} {native_args}")
    term.key("Enter")
    expected_inputs.append([expanded_skill(native_args)])
    screen = wait_for_turn(f"{SKILL_FINISHED} native")
    assert model_inputs() == expected_inputs
    assert_prompt(screen, native_args, palette="light")

    term.type(f"{SKILL_INLINE_PREFIX}/pty-sk")
    wait_for_selection()
    term.key("Tab")
    term.wait("Tab fills the inline skill without sending", lambda screen: (
        draft(screen, WIDE, f"{SKILL_INLINE_PREFIX}{SKILL_COMMAND}") and SKILL_DESCRIPTION not in screen
    ))
    assert model_inputs() == expected_inputs
    term.type(SKILL_INLINE_SUFFIX)
    term.wait("literal skill mention in the editor", lambda screen: draft(screen, WIDE, SKILL_INLINE))
    assert_inline_colors(palette="light")
    term.key("Enter")
    screen = wait_for_turn("PTY inline skill finished")
    expected_inputs.append([SKILL_INLINE])
    assert model_inputs() == expected_inputs
    assert_prompt_band(screen, SKILL_INLINE, palette="light")
    assert_inline_colors(palette="light")
    assert len([row for row in screen.splitlines() if re.search(r"✓ Skill pty-skill\s*$", row)]) == 1, screen
    assert saved_user_texts().count(SKILL_INLINE) == 1
    if not fullscreen:
        term.type(SKILL_SLASH_PROSE)
        term.wait("punctuated and unknown slash text in the editor", lambda screen: draft(screen, WIDE, SKILL_SLASH_PROSE))
        term.key("Enter")
        screen = wait_for_turn("PTY slash prose finished")
        assert screen.splitlines().count(f"❯ {SKILL_SLASH_PROSE}") == 1, screen
    verify_skill_browser(term)

    # The provider sees exactly the same expanded history after the skill disappears.
    term.skill_path.unlink()
    term.type("/reload")
    term.key("Enter")
    term.wait("reload without the skill", lambda screen: "Reloaded keybindings" in screen and draft(screen, WIDE))
    term.type("pty-prompt-skill-history")
    term.key("Enter")
    wait_for_turn("PTY prompt received skill-history")
    expected_inputs.append([expanded_skill(), expanded_skill(native_args)])
    assert model_inputs() == expected_inputs
    assert skill_block(native_args) in saved_user_texts()
    print(f"PASS {term.mode} skill completion, model history after removal, reload, resume and browser", flush=True)


def verify_reasoning(term):
    height = 52
    term.resize(WIDE, height)
    screen = wait_for_welcome(term)
    bounds = composer_bounds(screen, WIDE)
    assert bounds and "PTY Reasoning | xhigh" in screen.splitlines()[bounds[3] + 2], screen
    wide_preview = stream_thinking_preview(term)

    assert_backgrounds(term.screen(styled=True), {LIVE_THOUGHT: None, "reasoning-tail": None})

    def animated_header():
        return next(row for row in term.screen(styled=True).splitlines() if "◇" in row and "Thinking…" in row)

    first_frame = animated_header()
    term.wait("animated rail changes color while the model is paused", lambda _screen: animated_header() != first_frame)
    verify_live_preview_resize(term, wide_preview, height)
    verify_live_thought_toggle(term, wide_preview)
    first_label = start_reasoning_answer(term)
    (term.workspace / "finish-answer").touch()
    screen = term.wait("both completed thoughts and intervening tool output", lambda screen: (
        ANSWER_FINISHED in screen and "Ran Print reasoning fixture output" in screen and "Worked for" in screen
        and len(THOUGHT_DURATION.findall(screen)) == 2 and empty_composer(screen, WIDE)
    ))
    labels = THOUGHT_DURATION.findall(screen)
    assert labels[0] == first_label and ANSWER_TAIL in screen, screen
    assert_collapsed_thoughts(screen, *labels)
    print("PASS fullscreen thought auto-collapses after live expansion and keeps its duration", flush=True)

    term.key("C-e")
    screen = term.wait("Ctrl+E expands the most recent thought", lambda screen: "reasoning-second" in screen)
    assert "reasoning-begin" not in screen and empty_composer(screen, WIDE), screen
    term.key("C-e")
    screen = term.wait("Ctrl+E collapses the most recent thought", lambda screen: "reasoning-second" not in screen)

    def click_first_thought(screen):
        row, line = next((row, line) for row, line in enumerate(screen.splitlines(), 1) if first_label in line)
        term.click(line.index("◇") + 1, row)

    click_first_thought(screen)
    screen = term.wait("mouse expands the first thought", lambda screen: "reasoning-begin" in screen)
    assert "reasoning-tail" in screen and "reasoning-second" not in screen, screen
    term.key("Left")
    term.wait("left collapses the selected thought", lambda screen: "reasoning-begin" not in screen)
    term.key("Right")
    screen = term.wait("right expands the selected thought", lambda screen: "reasoning-begin" in screen)
    click_first_thought(screen)
    term.wait("mouse collapses the first thought", lambda screen: "reasoning-begin" not in screen)
    term.key("Right")
    term.wait("right reopens the first thought before resume", lambda screen: "reasoning-begin" in screen)
    print("PASS Ctrl+E and fullscreen mouse toggle individual thoughts", flush=True)

    screen = new_then_resume(term)
    assert_collapsed_thoughts(screen, *labels)
    click_first_thought(screen)
    screen = term.wait("mouse expands the restored first thought", lambda screen: "reasoning-begin" in screen)
    assert "reasoning-tail" in screen and "reasoning-second" not in screen, screen
    print("PASS resume restores exact thought labels and expansion", flush=True)

    assert_reasoning_backgrounds(term.screen(styled=True), "dark")
    term.type("/ui-theme light")
    term.key("Enter")
    light = theme_color("light", "muted")
    term.wait("light palette on the reasoning transcript", lambda screen: (
        empty_composer(screen, WIDE) and light in term.screen(styled=True)
    ))
    assert_reasoning_backgrounds(term.screen(styled=True), "light")
    term.key("C-o")
    term.wait("Ctrl+O expands reasoning tool output in light palette", lambda s: REASONING_TOOL_OUTPUT in s)
    assert_tool_background(term.screen(styled=True), REASONING_TOOL_OUTPUT, "light", WIDE)
    term.key("C-o")
    term.wait("Ctrl+O folds reasoning tool output back", lambda s: REASONING_TOOL_OUTPUT not in s)
    print("PASS only tool output has a panel background in both palettes", flush=True)

    term.type("/reload")
    term.key("Enter")
    screen = term.wait("reloaded reasoning transcript", lambda s: "Reloaded keybindings" in s and ANSWER_FINISHED in s)
    assert THOUGHT_DURATION.findall(screen) == labels and "reasoning-begin" not in screen, screen
    term.type("draft")
    term.key("Home", "C-e")
    term.type("!")
    term.wait("Ctrl+E retains its editing action in a draft", lambda s: has_prompt(s, WIDE, "draft!"))
    term.key("C-u")

    saved_session, = (term.root / "sessions").glob("*.jsonl")

    original_entries = saved_session.read_text(encoding="utf-8").splitlines()

    def set_fixture_durations():
        entries = [json.loads(line) for line in original_entries]
        timings = [entry["data"] for entry in entries if entry.get("customType") == "pi-slate-ui:thinking-duration"]
        for timing, ms in zip(timings, [100, 61234], strict=True):
            timing["ms"]["0"] = ms
        # Pi omits the native thinking region when a provider returned only a signature.
        first = next(entry["message"] for entry in entries if entry.get("id") == timings[0]["id"])
        first["content"][0]["thinking"] = ""
        saved_session.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")

    screen = new_then_resume(term, before_resume=set_fixture_durations)
    assert THOUGHT_DURATION.findall(screen) == ["◇ Thought · 0.1s", "◇ Thought · 61.2s"], screen
    assert screen.index("Thought · 0.1s") < screen.index(ANSWER_START), screen

    def remove_thought_timing():
        entries = [json.loads(line) for line in original_entries]
        timing_parents = {
            entry["id"]: entry["parentId"] for entry in entries
            if entry.get("customType") == "pi-slate-ui:thinking-duration"
        }
        assert len(timing_parents) == 2, entries
        legacy = []
        for entry in entries:
            if entry.get("id") in timing_parents:
                continue
            # Session playback follows parent IDs, including across custom records.
            while entry.get("parentId") in timing_parents:
                entry["parentId"] = timing_parents[entry["parentId"]]
            legacy.append(json.dumps(entry) + "\n")
        saved_session.write_text("".join(legacy), encoding="utf-8")

    screen = new_then_resume(term, before_resume=remove_thought_timing)
    assert len(re.findall(r"(?m)^\s*◇ Thought *$", screen)) == 2, screen
    assert "reasoning-second" not in screen, screen
    term.key("C-e")
    term.wait("Ctrl+E expands the legacy thought without a saved duration", lambda screen: "reasoning-second" in screen)
    print("PASS legacy thoughts without timing still collapse and expand", flush=True)

    term.type("PTY cancel reasoning")
    term.key("Enter")
    term.wait("gated cancellable thought", lambda screen: LIVE_THOUGHT in screen and "reasoning-cancelled" in screen)
    term.key("Escape")
    screen = term.wait("cancelled turn settles and collapses its thought", lambda screen: (
        "Interrupted after" in screen and empty_composer(screen, WIDE)
    ))
    cancelled_turn = screen.split("PTY cancel reasoning", 1)[1]
    assert THOUGHT_DURATION.search(cancelled_turn), screen
    assert all(text not in cancelled_turn for text in (LIVE_THOUGHT, "reasoning-cancelled", ANSWER_FINISHED)), screen
    term.key("C-e")
    term.wait("Ctrl+E expands the cancelled thought", lambda screen: "reasoning-cancelled" in screen)
    print("PASS Escape cancels gated thinking and the thought remains expandable", flush=True)

    term.type("PTY silent reasoning")
    term.key("Enter")
    term.wait("thinking starts without a text delta", lambda screen: LIVE_THOUGHT in screen)
    (term.root / "workspace" / "finish-silent-thinking").touch()
    screen = term.wait("silent thinking completes", lambda screen: (
        "Worked for" in screen.partition("PTY silent reasoning")[2] and empty_composer(screen, WIDE)
    ))
    turn = screen.partition("PTY silent reasoning")[2]
    label = THOUGHT_DURATION.search(turn)
    assert label and label.end() < turn.index(ANSWER_FINISHED), turn
    print("PASS measured duration survives a thinking run without any visible text", flush=True)


def verify_regular_reasoning(term):
    height = 55
    term.resize(WIDE, height)
    term.wait("thinking level beside the model name in the regular footer", lambda screen: (
        screen.rstrip().rpartition("\n")[2].lstrip().startswith(REASONING_MODEL + " · ")
    ))

    def assert_markdown_attributes():
        styled = term.screen(styled=True).splitlines()
        grid = MiniTerm(cols=WIDE, rows=len(styled))
        grid.feed("\r\n".join(styled).encode())
        for marker, bold, italic in (("Thought prose", False, True), ("Thought heading", True, None)):
            _, _, cells = grid.find_span(marker)
            assert_cells(cells, bold=bold, dim=True, italic=italic, label=f"regular {marker}")

    wide_preview = stream_thinking_preview(term)
    verify_live_preview_resize(term, wide_preview, height)
    verify_live_thought_toggle(term, wide_preview)
    assert_markdown_attributes()
    label = start_reasoning_answer(term)

    term.key("C-e")
    term.wait("Ctrl+E expands the completed thought during the regular answer", lambda s: (
        "reasoning-tail" in s and ANSWER_START in s
    ))
    assert_markdown_attributes()
    term.key("C-e")
    screen = term.wait("Ctrl+E collapses the completed thought during the regular answer", lambda s: "reasoning-tail" not in s)
    assert_collapsed_thoughts(screen, label)
    term.key("C-e")
    term.wait("Ctrl+E reopens the completed thought during the regular answer", lambda s: "reasoning-tail" in s)

    (term.workspace / "finish-answer").touch()
    screen = term.wait("regular reasoning turn settles", lambda s: "Worked for" in s and ANSWER_FINISHED in s)
    labels = THOUGHT_DURATION.findall(screen)
    assert len(labels) == 2 and labels[0] == label and ANSWER_TAIL in screen, screen
    assert all(marker in screen for marker in ("reasoning-begin", "reasoning-mid", "reasoning-tail")), screen
    assert "reasoning-second" not in screen, screen
    assert_markdown_attributes()
    print("PASS regular thought auto-collapses after live expansion and can be reopened with Markdown styling", flush=True)

    screen = new_then_resume(term)
    assert_collapsed_thoughts(screen, *labels)
    term.key("C-e")
    screen = term.wait("Ctrl+E expands only the latest restored regular thought", lambda s: "reasoning-second" in s)
    assert "reasoning-begin" not in screen and "reasoning-tail" not in screen, screen
    term.key("C-e")
    screen = term.wait("Ctrl+E collapses the latest restored regular thought", lambda s: "reasoning-second" not in s)
    assert_collapsed_thoughts(screen, *labels)

    settings = term.root / "agent" / "settings.json"
    term.key("C-t")
    screen = term.wait("Pi hides regular thinking blocks and saves the setting", lambda s: (
        "Thinking blocks: hidden" in s and json.loads(settings.read_text(encoding="utf-8")).get("hideThinkingBlock") is True
    ))
    assert "reasoning-begin" not in screen and "reasoning-second" not in screen, screen
    term.type("PTY cancel reasoning")
    term.key("Enter")
    screen = term.wait("hidden regular thinking continues streaming", lambda s: "Thinking…" in s)
    assert "reasoning-cancelled" not in screen, screen
    term.key("Escape")
    screen = term.wait("hidden regular thought settles", lambda s: "Interrupted after" in s)
    assert "reasoning-cancelled" not in screen, screen
    term.key("C-t")
    term.wait("Pi restores regular thinking visibility", lambda s: "Thinking blocks: visible" in s and "reasoning-cancelled" in s)

    term.type("!printf 'reasoning scroll row %s\\n' $(seq 1 80)")
    term.key("Enter")
    term.wait("regular shell output completes", lambda s: "reasoning scroll row 80" in s)
    term.key("C-o")
    term.wait("completed thought scrolls off the active screen", lambda s: (
        "reasoning scroll row 80" in s and "reasoning-tail" not in s
    ))
    history = term.run("capture-pane", "-p", "-S", "-", "-E", "-1", "-t", term.target)
    assert all(marker in history for marker in ("reasoning-begin", "Thought heading", "reasoning-mid", "reasoning-tail", "reasoning-second")), history
    print("PASS regular resume, per-block Ctrl+E, hideThinkingBlock and retained scrollback", flush=True)


def verify_regular(term):
    def minimal_prompt(screen, text="", usage="████ 0%"):
        lines = [line.strip() for line in screen.splitlines() if line.strip()]
        return (
            len(lines) >= 2 and lines[-2] == f"❯ {text}".rstrip()
            and lines[-1].startswith(f"{MODEL} · {usage} · ")
        )

    screen = term.wait("installed extension with regular-mode prompt and footer", lambda screen: (
        "/ui-theme · /skills · /hotkeys" in screen and minimal_prompt(screen)
    ))
    assert not composer(screen, WIDE), screen
    term.type("/mod")
    screen = term.wait("inline command hint below the regular prompt", lambda s: (
        "↑/↓ navigate · enter confirm · esc cancel" in s and re.search(r"(?m)^▸ /model\s+", s)
    ))
    assert "/ui-theme · /skills · /hotkeys" in screen and f"{MODEL} · ████ 0%" not in screen, screen
    term.key("Escape")
    term.wait("Escape restores just the typed prefix", lambda s: minimal_prompt(s, "/mod"))
    term.key("C-u")
    term.type(PROMPT)
    term.wait("regular-mode prompt retains the CJK draft", lambda screen: minimal_prompt(screen, PROMPT))
    term.key("Enter")
    screen = term.wait("regular-mode folded tool headers and updated context usage in the footer", lambda screen: (
        FINISHED in screen and minimal_prompt(screen, usage="████ 0%")
        and "Code Mode · Read the nested fixture · 1 call" in screen
        and "Ran Print the fixture output" in screen
    ))
    assert "sample.txt" in screen and not composer(screen, WIDE), screen
    assert "pty-bash-output" not in screen and "pty-code-output" not in screen, screen
    term.key("C-o")
    screen = term.wait("regular-mode Ctrl+O expands bash and codemode output", lambda screen: (
        "pty-bash-output" in screen and "pty-code-output" in screen and "✓ Read nested.txt" in screen
    ))
    lines = screen.splitlines()
    title = next(index for index, row in enumerate(lines) if "Ran Print the fixture output" in row)
    assert [row.strip() for row in lines[title:title + 4]] == [
        "✓ Ran Print the fixture output",
        "│ $ # Summary: Print the fixture output",
        r"│ printf '%s%s\n' 'pty-bash-' 'output'",
        "│ pty-bash-output",
    ], screen
    assert_backgrounds(term.screen(styled=True), {"│ pty-bash-output": None})
    assert sum(row.strip() == "│ (no output)" for row in lines) == 2, screen
    term.key("C-o")
    term.wait("regular-mode Ctrl+O folds tool output again", lambda screen: "pty-bash-output" not in screen)
    print("PASS installed package discovery, minimal prompt and regular-mode tool output with context usage")


def verify_regular_hints(term):
    term.wait("regular composer before narrow completion", lambda s: re.search(r"(?m)^❯\s*$", s))
    term.resize(30)
    term.type("/mod")
    term.wait("whole confirm and cancel hints in the 30-column regular menu", lambda s: (
        selected_command(s, "/model") and "enter confirm" in s and "esc cancel" in s
    ))
    term.key("Escape")
    term.wait("Escape restores the typed prefix at 30 columns", lambda s: (
        re.search(r"(?m)^❯ /mod\s*$", s) and not selected_command(s, "/model")
    ))
    term.key("C-u")
    term.resize(WIDE)
    term.wait("wide regular composer after narrow completion", lambda s: (
        re.search(r"(?m)^❯\s*$", s) and MODEL in s
    ))
    print("PASS regular completion shows whole confirm and cancel hints at 30 columns", flush=True)


def plugin_transcript_columns(term):
    term.resize(WIDE, 66)
    if term.mode == "fullscreen":
        wait_for_welcome(term)
    else:
        term.wait("regular composer", lambda screen: MODEL in screen)
    term.type("PTY exercise plugin transcript")
    term.key("Enter")
    term.wait("direct plugin tool results", lambda screen: FINISHED in screen and "pty-tool-plain-end" in screen)
    term.type("/pty-transcript")
    term.key("Enter")
    labels = [
        f"pty-{kind}-{variant}"
        for kind in ("tool", "message", "entry")
        for variant in ("padded", "plain")
    ]
    screen = term.wait("plugin transcript outputs", lambda screen: (
        "Ran Print the transcript reference" in screen and all(f"{label}-end" in screen for label in labels)
    ))
    assert "pty-transcript-reference" not in screen, screen
    lines = screen.splitlines()
    styled = term.screen(styled=True).splitlines()

    def locate(marker, from_lines=lines):
        matches = [(row, line.index(marker) + 1) for row, line in enumerate(from_lines, 1) if marker in line]
        assert len(matches) == 1, "\n".join(from_lines)
        return matches[0]

    columns = {notice: locate(notice)[1] for notice in (
        "pty-plugin-info", "Warning: pty-plugin-warning", "Error: pty-plugin-error",
    )}
    for label in labels:
        row, start = locate(f"{label}-start")
        indent_row, indent = locate(f"{label}-indent")
        end_row, end = locate(f"{label}-end")
        blank = "│" if label.startswith("pty-tool-") else ""
        assert indent_row == row + 2 and end_row == row + 3 and lines[row].strip() == blank, screen
        assert indent == start + 4 and end == start, screen
        # Capture the bold styling on the first body line.
        prefix = styled[row - 1].split(f"{label}-start", 1)[0]
        assert re.search(r"\x1b\[[\d;]*\b1(?:;\d+)*m", prefix), styled[row - 1]
        columns[label] = start

    term.key("C-o")
    expanded_screen = term.wait("expanded built-in tool body column", lambda s: "pty-transcript-reference" in s)
    expanded_lines = expanded_screen.splitlines()
    reference_row, reference = locate("pty-transcript-reference", expanded_lines)
    assert expanded_lines[reference_row - 1][:reference - 1].strip() in ("┃", "│"), expanded_screen
    term.key("C-o")
    screen = term.wait("collapsed built-in tool hides output again", lambda s: "pty-transcript-reference" not in s)
    lines = screen.splitlines()
    print(f"{term.mode} first visible columns (1-based), built-in tool body={reference}: {columns}", flush=True)

    if term.mode == "fullscreen":
        marker = "pty-tool-padded-indent"
        row, column = locate(marker)
        term.click(column, row)
        term.wait("clicking the plugin tool body expands the result", lambda screen: "pty-tool-padded-expanded" in screen)
        term.click(column, row)
        term.wait("clicking the plugin tool body again collapses it", lambda screen: "pty-tool-padded-expanded" not in screen)
        print(f"PASS fullscreen tool body click at column {column}, row {row}", flush=True)
    return reference, columns


def verify_plugin_transcript(pi, tmux):
    with terminal(pi, tmux, EXTENSION, mode="fullscreen", plugin_transcript=True) as term:
        fullscreen_reference, fullscreen_columns = plugin_transcript_columns(term)
    with terminal(pi, tmux, EXTENSION, mode="regular", plugin_transcript=True) as term:
        regular_reference, regular_columns = plugin_transcript_columns(term)

    assert regular_reference == 4 and all(
        column == regular_reference for column in regular_columns.values()
    ), (regular_reference, regular_columns)
    assert fullscreen_reference == 5 and all(
        column == fullscreen_reference for column in fullscreen_columns.values()
    ), (fullscreen_reference, fullscreen_columns)
    print("PASS plugin bodies align with built-in tool output in fullscreen and regular modes", flush=True)


def verify_render_hooks(pi, tmux, *, probe=False):
    checks = []
    for mode in ("fullscreen", "regular"):
        try:
            with terminal(pi, tmux, EXTENSION, mode=mode, render_hooks=True) as term:
                render_hooks_scenario(term, checks, probe=probe)
        except AssertionError as error:
            if not probe:
                raise
            checks.append(str(error))
            print(f"MISS {mode} scenario could not continue\n{error}", flush=True)
    failures = [check for check in checks if check]
    if failures and not probe:
        raise AssertionError("\n\n".join(failures))
    if not failures:
        print("PASS third-party render hooks, component input, and resume without the fixture", flush=True)


def render_hooks_scenario(term, checks, *, probe):
    fullscreen = term.mode == "fullscreen"
    title = "Call spindle_dial"
    target = "pty-dial-target"
    raw_tail = "pty-raw-dial-tail"
    frame_markers = ("spindle_", "pty-dial-", "pty-stamp-", "pty-raw-", "Resume Session", "Resumed session")

    def evidence_rows(screen):
        return "\n".join(f"{i}: {line.rstrip()!r}" for i, line in enumerate(screen.splitlines(), 1)
                         if any(marker in line for marker in frame_markers) and "pty-raw-dial-line-" not in line)

    def record(label, ok, evidence):
        label = f"{term.mode} {label}"
        if probe:
            print(f"{'OK' if ok else 'MISS'} {label}", flush=True)
        if not ok:
            if isinstance(evidence, str):
                evidence = evidence_rows(evidence) or evidence.strip()
            checks.append(f"{label}\n{evidence}")

    def frame(label, ready):
        try:
            screen = term.wait(label, ready, timeout=2 if probe else 8)
        except AssertionError:
            screen = term.screen()
            record(f"wait for {label}", False, screen)
        styled = term.screen(styled=True)
        if probe:
            print(f"{term.mode} {label}\n" + (evidence_rows(styled) or "(no matching rows)"), flush=True)
        return screen, styled

    def submit(text):
        term.type(text)
        term.key("Enter")

    def active_draft(screen):
        if fullscreen:
            return has_prompt(screen, WIDE, "x")
        return bool(re.search(r"(?m)^❯ x *$", screen))

    term.resize(WIDE, 66)
    term.wait("render-hooks startup", lambda screen: len(screen.splitlines()) == 66 and MODEL in screen)
    submit("PTY exercise render hooks")
    partial = "pty-dial-partial"
    screen, styled = frame("partial", lambda s: partial in s or "pty-raw-dial-partial" in s)
    record("partial update uses the custom body", partial in screen and "pty-raw-dial-partial" not in screen, screen)
    record("running common title", f"▸ {title}" in screen, screen)
    if partial in screen:
        row = next(line for line in styled.splitlines() if partial in line)
        record("initial custom body keeps bold ANSI", bool(re.search(
            r"\x1b\[[\d;]*\b1(?:;\d+)*m", row.split(partial, 1)[0],
        )), row)
    if fullscreen:
        record("common title and body share the fullscreen main column", bool(re.search(
            rf"(?m)^  │ ▸ {title}.*\n(?:^  │ *\n)?^  │ {partial}", screen,
        )), screen)
        try:
            assert_tool_background(styled, partial, "dark", WIDE)
        except (AssertionError, ValueError):
            record("custom body uses the fullscreen tool panel background", False, styled)
        else:
            record("custom body uses the fullscreen tool panel background", True, styled)

    term.key("C-o")
    screen, _ = frame("partial expanded", lambda s: target in s or '"fail": false' in s)
    record("Ctrl+O expands the live component", target in screen, screen)

    mouse_state = None
    if fullscreen:
        hit = next(((i, line) for i, line in enumerate(screen.splitlines(), 1) if target in line), None)
        if hit:
            row, line = hit
            width = re.search(r"paint=(\d+)", line)
            term.click(line.index(target) + 4, row)
            screen, _ = frame("mouse", lambda s: "mouse=3,1," in s or target not in s)
            mouse_state = f"mouse=3,1,{width[1]}" if width else None
            record("body click uses component-local x, y and render width", mouse_state and mouse_state in screen, screen)
            term.key("x")
            screen, _ = frame("input", lambda s: "keys=1" in s or active_draft(s))
            record("clicked component receives focus and keyboard input", "focus=1 keys=1" in screen, screen)
        else:
            record("body click uses component-local x, y and render width", False, screen)
            record("clicked component receives focus and keyboard input", False, screen)

    (term.workspace / "finish-dial").touch()
    screen, _ = frame("success", lambda s: FINISHED in s)
    record("success keeps the custom body and expanded state", all(
        marker in screen for marker in ("pty-dial-success", target)
    ) and "pty-raw-dial-success" not in screen, screen)
    record("success common title", f"✓ {title}" in screen, screen)
    if fullscreen:
        record("component state survives partial-to-success redraw", mouse_state and bool(re.search(
            rf"{mouse_state} focus=[01] keys=1", screen,
        )), screen)
        # Return focus to the editor before sending the next fixture prompt.
        editor = next(((i, line) for i, line in reversed(list(enumerate(screen.splitlines(), 1)))
                       if re.match(r"^  ❯", line)), None)
        if editor:
            row, line = editor
            term.click(line.index("❯") + 3, row)
        if active_draft(screen):
            term.key("C-u")

    submit("PTY exercise render failure")
    screen, styled = frame("failure and fallback tools", lambda s: s.count(FINISHED) == 2)
    failure_screen = screen.partition("PTY exercise render failure")[2]
    failure_style = styled.partition("PTY exercise render failure")[2]
    record("failure uses the custom body", "pty-dial-failure" in failure_screen and
           "pty-raw-dial-error" not in failure_screen, screen)
    error_color = theme_color("dark", "error")
    record("failed common title uses the error color", any(
        f"✗ {title}" in re.sub(r"\x1b\[[\d;]*m", "", line) and error_color in line
        for line in failure_style.splitlines()
    ), styled)
    record("call-only tool keeps its custom call and raw result", all(
        marker in failure_screen for marker in ("pty-stamp-custom", "pty-raw-stamp")
    ), screen)
    stamp = failure_screen.partition("✓ Call spindle_stamp")[2].partition("✓ Call spindle_plain")[0]
    stamp_body = stamp.partition("pty-stamp-custom")[2]
    record("expanded custom call sits between the common title and generic result", "pty-raw-stamp" in stamp_body, screen)
    plain = failure_screen.partition("✓ Call spindle_plain")[2]
    record("hook-free tool uses the common title and raw result", "pty-raw-plain" in plain, screen)

    messages = [entry["message"] for path in (term.root / "sessions").glob("*.jsonl")
                for line in path.read_text(encoding="utf-8").splitlines()
                if (entry := json.loads(line)).get("type") == "message" and entry["message"]["role"] == "toolResult"]
    raw_messages = {message["toolCallId"]: "\n".join(
        block["text"] for block in message["content"] if block["type"] == "text"
    ) for message in messages}
    record("session stores raw final tool results", all(marker in raw_messages.get(call_id, "") for call_id, marker in (
        ("pty-dial-success", raw_tail), ("pty-dial-failure", "pty-raw-dial-error"),
        ("pty-stamp", "pty-raw-stamp"), ("pty-plain", "pty-raw-plain"),
    )) and all("pty-dial-partial" not in text and "pty-raw-dial-partial" not in text
               for text in raw_messages.values()), raw_messages)

    term.launch(fixture=False)
    term.wait("Pi restarted without the tool fixture", lambda s: MODEL in s and FINISHED not in s)
    submit("/resume")
    frame("resume picker", lambda s: "Resume Session" in s and SESSION_NAME in s)
    term.key("Enter")
    screen, _ = frame("resumed", lambda s: FINISHED in s and "Resumed session" in s)
    record("resume keeps error output visible and folds succeeded raw results without the fixture", (
        "pty-raw-dial-error" in screen
        and all(marker not in screen for marker in (
            "pty-raw-dial-success", "pty-raw-stamp", "pty-raw-plain",
            "pty-dial-success", "pty-dial-failure", "pty-stamp-custom",
        ))
    ), screen)
    record("resumed raw result starts collapsed", raw_tail not in screen, screen)
    term.key("C-o")
    screen, _ = frame("resumed expanded", lambda s: raw_tail in s)
    record("Ctrl+O expands raw saved history", all(
        marker in screen for marker in (raw_tail, "pty-raw-dial-success", "pty-raw-stamp", "pty-raw-plain")
    ), screen)


def git(term, *args):
    return subprocess.check_output(
        ["git", *args], cwd=term.workspace, env=term.env,
        text=True, stderr=subprocess.PIPE, timeout=10,
    ).strip()


def verify_git_header(pi, tmux):
    def prepare(term):
        git(term, "init", "--quiet", "--initial-branch=main")
        git(term, "add", "sample.txt", "nested.txt")
        git(term, "-c", "user.name=PTY Fixture", "-c", "user.email=pty@example.test",
            "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "initial")

        if term.mode == "regular":
            term.env["GIT_TRACE2_EVENT"] = str(term.root / "git-events.jsonl")

    workspace_name = "项目工作区"
    with terminal(pi, tmux, EXTENSION, prepare=prepare, workspace_name=workspace_name) as term:
        def location(screen, width=WIDE):
            bounds = composer_bounds(screen, width)
            if not bounds:
                return ""
            lines = screen.splitlines()
            return lines[bounds[3] + 1].strip() if bounds[3] + 1 < len(lines) else ""

        def bottom_telemetry(screen, width=WIDE):
            bounds = composer_bounds(screen, width)
            if not bounds:
                return ""
            lines = screen.splitlines()
            return lines[bounds[3] + 2].strip() if bounds[3] + 2 < len(lines) else ""

        def has_location(suffix, width=WIDE):
            pattern = re.compile(rf"{re.escape(workspace_name)} \| \ue725 {re.escape(suffix)}(?:\s|$)")
            return lambda screen: bool(pattern.search(location(screen, width)))

        screen = term.wait("current directory before Git branch", has_location("main"))
        assert sum(workspace_name in row for row in screen.splitlines()) == 2, screen
        sample = term.workspace / "sample.txt"
        sample.write_text("stage 1\nstage 2\nstage 3\n", encoding="utf-8")
        git(term, "add", "sample.txt")
        term.wait("staged-only diff in the statusline", has_location("main +3 −1"))

        term.type("PTY draft")
        draft_screen = term.wait("active draft", lambda s: has_prompt(s, WIDE, "PTY draft"))
        assert sum(workspace_name in row for row in draft_screen.splitlines()) == 1, draft_screen
        (term.workspace / "untracked.txt").write_text("not staged\n" * 19, encoding="utf-8")
        (term.workspace / "nested.txt").write_text("", encoding="utf-8")
        sample.write_text("worktree 1\nworktree 2\n", encoding="utf-8")
        term.wait("external edit shows the net diff without untracked lines or double counting", has_location("main +2 −2"))
        git(term, "switch", "--quiet", "-c", "测试")
        term.wait("external branch switch with diff", has_location("测试 +2 −2"))
        term.resize(28)
        term.wait("CJK workspace and branch compact cleanly at 28 cols",
                  lambda s: f"{workspace_name} | \ue725 测试*" in location(s, 28))
        term.resize(NARROW)
        term.wait("narrow statusline stays within bounds and keeps model",
                  lambda s: "PTY Model" in bottom_telemetry(s, NARROW) and all(len(l) <= NARROW for l in s.splitlines()))
        term.resize(WIDE)
        git(term, "switch", "--quiet", "--detach")
        term.wait("detached HEAD with diff", has_location("detached +2 −2"))
        git(term, "restore", "--source=HEAD", "--staged", "--worktree", "--", "sample.txt", "nested.txt")
        term.wait("untracked-only directory has no line changes", has_location("detached"))

    with terminal(pi, tmux, EXTENSION, mode="regular", prepare=prepare) as term:
        sample = term.workspace / "sample.txt"
        sample.write_text("regular mode edit\n", encoding="utf-8")
        visible_status = "/workspace · main +1 −1"
        term.wait("regular card displays Git changes", lambda s: visible_status in s)
        term.type("!printf 'scroll row %s\\n' $(seq 1 80)")
        term.key("Enter")
        term.wait("regular shell output", lambda s: "scroll row 80" in s)
        term.key("C-o")
        term.wait("regular header scrolls out of view", lambda s: "scroll row 80" in s and visible_status not in s)
        def diff_starts():
            events = (term.root / "git-events.jsonl").read_text(encoding="utf-8").splitlines()
            return sum(1 for line in events if (event := json.loads(line)).get("event") == "start"
                       and "--shortstat" in event.get("argv", []))

        scans = diff_starts()
        assert scans > 0, "expected to observe a Git scan while the header was visible"
        sample.write_text("regular mode edit\nsecond line\n", encoding="utf-8")
        time.sleep(2.2)
        assert diff_starts() == scans, "an offscreen regular header launched git diff"
        history = term.run("capture-pane", "-p", "-S", "-", "-t", term.target)
        assert visible_status in history and "/workspace · main +2 −1" not in history, history
        term.key("C-o")
        term.resize(WIDE, 120)
        term.wait("visible header catches up after hidden edits", lambda s: "/workspace · main +2 −1" in s)
    print("PASS Git header order, net diff, external edit, branch switch, CJK path, detached HEAD and regular scrollback", flush=True)


def executable(name):
    path = shutil.which(name)
    if path is None:
        raise SystemExit(f"Missing executable: {name}")
    return os.path.abspath(path)


def configure_compact_mode(term):
    settings_path = term.root / "agent" / "settings.json"
    settings = json.loads(settings_path.read_text(encoding="utf-8"))
    for step in ("build", "test", "deploy"):
        skill = term.root / "agent" / "skills" / step / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text(f"---\nname: {step}\ndescription: Release checklist for {step}\n---\n\nVerify {step}.\n", encoding="utf-8")
    settings["compact"] = True
    settings_path.write_text(json.dumps(settings), encoding="utf-8")


def verify_compact_categories(term):
    prompt = "请核对发布清单"
    answer = "发布检查通过，可以部署。"
    full = "│ ✓ 2× Bash · 3× Code Mode · 3× Skills · 2× Call Subagent"
    short = "│ ✓ 2× Bash · 3× Code Mode · 2 more"
    wait_for_welcome(term)
    term.type(prompt)
    term.key("Enter")
    term.wait("release checks finished", lambda s: answer in s)
    for palette in ("dark", "light"):
        if palette == "light":
            term.type("/ui-theme light")
            term.key("Enter")
        band = theme_color(palette, "userMessageBg", background=True)
        term.wait(f"{palette} prompt band", lambda _: band in term.screen(styled=True))
        for width in (120, 80, 60, NARROW):
            term.resize(width, 24)
            screen = term.wait(f"{palette} mixed categories at {width}", lambda s: empty_composer(s, width) and answer in s)
            expected = short if width == NARROW else full
            lines = screen.splitlines()
            row = next(i for i, line in enumerate(lines) if prompt in line)
            assert lines[row + 1:row + 4] == [f"  {expected}", "", f"  {answer}"], screen
            assert screen.count("│") == 1 and "Worked for" not in screen, screen
            assert all(display_width(line) <= width for line in lines), screen

    # The narrow remainder is part of the same clickable row as the visible categories.
    term.click(lines[row + 1].index("2 more") + 2, row + 2)
    header = "│ ▾ 10 tool calls · 3 skills"
    expanded = term.wait("expand hidden categories", lambda s: header in s and answer in s)
    for label, count in (("Ran Check", 2), ("Code Mode · Check", 3), ("Skill", 3), ("Call subagent", 2)):
        assert expanded.count(f"│ ✓ {label}") == count, expanded
    term.click(expanded.splitlines()[row + 1].index("10 tool calls") + 2, row + 2)
    term.wait("collapse mixed categories", lambda s: short in s and s.count("│") == 1 and answer in s)
    term.resize(120, HEIGHT)
    term.wait("restore hidden categories", lambda s: full in s and answer in s and empty_composer(s, 120))
    print("PASS compact Bash, Code Mode, Skills and Call Subagent categories, narrow mouse expansion and both palettes", flush=True)


def verify_compact_grouping(term):
    collapsed = "│ List · 3× Read · Search · 2× Edit · Bash · Skill"
    summary = f"{collapsed} · 2 files changed +3 -2 · ✗ 1 failed"

    def has_failed_bash_output(screen_text):
        lines = [line.rstrip("│┃ ").strip() for line in screen_text.splitlines()]
        return (
            "┃ ✗ Ran Verify fail" in lines
            and "┃ cg-oops" in lines
            and "┃ Command exited with code 2" in lines
        )

    screen = term.wait("compact startup", lambda s: "Resume session" in s and MODEL in s)
    term.type("PTY compact grouping")
    term.key("Enter")
    screen = term.wait(
        "compact grouping settled",
        lambda s: "PTY compact grouping finished" in s and "Worked for" not in s and collapsed in s,
    )
    assert screen.count(summary) == 1, screen
    assert "Skill pty-skill" not in screen, screen
    assert "sample.txt" not in screen and "◇ Thought" not in screen, screen
    assert "cg-oops" not in screen and "Command exited with code 2" not in screen, screen
    assert "Read 2 files" not in screen, screen
    assert "cg-thought-marker" not in screen, screen

    # Click the category row -> expands header + folded Thought + tools including failed bash
    row, line = next((i, l) for i, l in enumerate(screen.splitlines(), 1) if collapsed in l)
    term.click(line.index(collapsed) + 4, row)
    expanded = term.wait(
        "compact group expanded by mouse click",
        lambda s: "│ ▾ 9 tool calls" in s and "◇ Thought" in s and "│ ✓ List ." in s and "│ ✓ Read sample.txt" in s and has_failed_bash_output(s),
    )
    assert "│ ✓ Skill pty-skill" in expanded, expanded

    # Click Read sample.txt inside the expanded group -> expands that member individually
    r_read, l_read = next((i, l) for i, l in enumerate(expanded.splitlines(), 1) if "│ ✓ Read sample.txt" in l)
    term.click(l_read.index("Read") + 2, r_read)
    term.wait("member expanded inside compact group", lambda s: "pty-read-output" in s)

    # Click ▾ 9 tool calls header -> re-collapses entire group including expanded member and failed bash
    screen_now = term.screen()
    r_hdr, l_hdr = next((i, l) for i, l in enumerate(screen_now.splitlines(), 1) if "│ ▾ 9 tool calls" in l)
    term.click(l_hdr.index("9 tool calls") + 2, r_hdr)
    term.wait(
        "compact group collapsed by header click",
        lambda s: collapsed in s and "│ ▾ 9 tool calls" not in s and "pty-read-output" not in s and "cg-oops" not in s and "Command exited with code 2" not in s,
    )

    # Click the categories -> expand Edit sample.txt -> verify ▾ header stays -> collapse all
    screen_now = term.screen()
    r_ed, l_ed = next((i, l) for i, l in enumerate(screen_now.splitlines(), 1) if collapsed in l)
    term.click(l_ed.index(collapsed) + 4, r_ed)
    ed_expanded = term.wait(
        "edited group expanded by mouse click",
        lambda s: "│ ▾ 9 tool calls" in s and "│ ✓ Edit sample.txt" in s and "│ ✓ Edit nested.txt" in s,
    )
    r_first, l_first = next((i, l) for i, l in enumerate(ed_expanded.splitlines(), 1) if "│ ✓ Edit sample.txt" in l)
    term.click(l_first.index("Edit") + 2, r_first)
    first_expanded = term.wait(
        "first edit member expanded while group header stays",
        lambda s: "│ ▾ 9 tool calls" in s and "pty-read-edited" in s,
    )
    r_ed_hdr, l_ed_hdr = next((i, l) for i, l in enumerate(first_expanded.splitlines(), 1) if "│ ▾ 9 tool calls" in l)
    term.click(l_ed_hdr.index("9 tool calls") + 2, r_ed_hdr)
    term.wait(
        "edited group collapsed by header click",
        lambda s: collapsed in s and "│ ▾ 9 tool calls" not in s and "pty-read-edited" not in s,
    )

    # Fix 2: independently expanded Thought (Ctrl+E) must stay outside adjacent group
    term.key("C-e")
    indep_exp = term.wait("independent thought expanded", lambda s: "cg-thought-marker" in s)
    r_exp_i, l_exp_i = next((i, l) for i, l in enumerate(indep_exp.splitlines(), 1) if collapsed in l)
    term.click(l_exp_i.index(collapsed) + 4, r_exp_i)
    indep_grp = term.wait("group expanded below independent thought", lambda s: "│ ▾ 9 tool calls" in s and "cg-thought-marker" in s)
    indep_lines = indep_grp.splitlines()
    assert next(i for i, l in enumerate(indep_lines) if "cg-thought-marker" in l) < next(i for i, l in enumerate(indep_lines) if "│ ▾ 9 tool calls" in l), indep_grp
    time.sleep(0.65)
    r_hdr_i, l_hdr_i = next((i, l) for i, l in enumerate(indep_lines, 1) if "│ ▾ 9 tool calls" in l)
    term.click(l_hdr_i.index("9 tool calls") + 2, r_hdr_i)
    term.wait("independent thought stays visible after group collapse", lambda s: collapsed in s and "cg-thought-marker" in s)
    term.key("C-e")
    term.wait("independent thought collapsed", lambda s: "cg-thought-marker" not in s)

    # Fix 3: manual group expand followed by global Ctrl+O breaks ALL groups including manually expanded ones
    screen_now = term.screen()
    r_ed_g, l_ed_g = next((i, l) for i, l in enumerate(screen_now.splitlines(), 1) if collapsed in l)
    term.click(l_ed_g.index(collapsed) + 4, r_ed_g)
    term.wait("edited group manually expanded before Ctrl+O", lambda s: "│ ▾ 9 tool calls" in s)
    term.key("C-o")
    ctrl_o_exp = term.wait("Ctrl+O global expand breaks all groups", lambda s: "Tool output: expanded" in s and "│ ▾ 9 tool calls" not in s)
    assert collapsed not in ctrl_o_exp and "│ ▾ 9 tool calls" not in ctrl_o_exp, ctrl_o_exp
    term.key("C-o")
    term.wait("Ctrl+O global collapse restores groups", lambda s: summary in s)

    # Drop change details and then categories before losing diff totals or the failure count.
    for width, label in ((80, collapsed), (60, "│ List · 3× Read · Search · 3 more"), (NARROW, "│ List · 5 more")):
        term.resize(width, 24)
        narrow = term.wait(f"compact failure at {width}", lambda s: empty_composer(s, width) and "PTY compact grouping finished" in s)
        assert f"{label} +3 -2 · ✗ 1 failed" in narrow, narrow
        assert all(display_width(line) <= width for line in narrow.splitlines()), narrow
    term.resize(WIDE, HEIGHT)
    term.wait("compact wide restore", lambda s: summary in s and empty_composer(s, WIDE))

    # Switch light theme and verify group survives cleanly
    term.type("/ui-theme light")
    term.key("Enter")
    term.wait("compact light theme", lambda s: summary in s)

    # Live /ui-compact off / on without /reload
    term.type("/ui-compact off")
    term.key("Enter")
    term.wait("compact off ungroups live", lambda s: "Worked for" in s and "│ ✓ List ." in s and "│ ✓ Read sample.txt" in s and collapsed not in s)
    term.type("/ui-compact on")
    term.key("Enter")
    term.wait("compact on re-groups live", lambda s: summary in s and "cg-oops" not in s)

    # /reload preserves single grouped rows with no duplicate rows or broken click handlers
    term.type("/reload")
    term.key("Enter")
    reloaded = term.wait("compact after reload", lambda s: "Reloaded" in s and collapsed in s and "PTY compact grouping finished" in s)
    assert reloaded.count(summary) == 1, reloaded
    r_exp, l_exp = next((i, l) for i, l in enumerate(reloaded.splitlines(), 1) if collapsed in l)
    term.click(l_exp.index(collapsed) + 4, r_exp)
    term.wait("compact click works after reload", lambda s: "│ ▾ 9 tool calls" in s and has_failed_bash_output(s))
    time.sleep(0.65)
    term.click(l_exp.index(collapsed) + 4, r_exp)
    term.wait("compact collapses after reload", lambda s: collapsed in s and "│ ▾ 9 tool calls" not in s and "cg-oops" not in s and "Command exited with code 2" not in s)

    # Fix 1: clicking a historical group must NOT redirect Ctrl+E away from latest Thought
    (term.workspace / "title-thinking.done").write_text("", encoding="utf-8")
    term.type("PTY title thinking")
    term.key("Enter")
    term.wait("second turn with latest thinking settled", lambda s: "PTY fixture finished" in s and "Worked for" not in s)
    term.key("C-e")
    term.wait("first Ctrl+E expands latest thought", lambda s: "Analyzing configuration" in s)
    term.key("C-e")
    term.wait("second Ctrl+E collapses latest thought", lambda s: "Analyzing configuration" not in s)
    hist_screen = term.screen()
    r_hist, l_hist = next((i, l) for i, l in enumerate(hist_screen.splitlines(), 1) if collapsed in l)
    col_hist = l_hist.index(collapsed) + 4
    time.sleep(0.65)
    term.click(col_hist, r_hist)
    term.wait("historical group expanded", lambda s: "│ ▾ 9 tool calls" in s)
    time.sleep(0.65)
    term.click(col_hist, r_hist)
    term.wait("historical group collapsed", lambda s: collapsed in s and "│ ▾ 9 tool calls" not in s)
    term.key("C-e")
    after_ctrl_e = term.wait("Ctrl+E still expands latest thought", lambda s: "Analyzing configuration" in s)
    assert "cg-thought-marker" not in after_ctrl_e, after_ctrl_e
    term.key("C-e")
    term.wait("latest thought collapsed again", lambda s: "Analyzing configuration" not in s)
    term.type("PTY exercise plugin transcript")
    term.key("Enter")
    plugin_summary = "│ ✓ Bash · 2× Other"
    plugins = term.wait("native plugin calls fold alongside shell", lambda s: (
        plugin_summary in s and s.count("PTY fixture finished") >= 2
    ))
    assert "pty-tool-plain" not in plugins and "PTY transcript padded" not in plugins, plugins
    term.key("C-o")
    term.wait("global expansion restores native plugin results", lambda s: (
        "pty-tool-padded-expanded" in s and "pty-tool-plain-expanded" in s
    ))
    term.key("C-o")
    term.wait("plugin group restored", lambda s: plugin_summary in s and "pty-tool-plain" not in s)

    term.type("/pty-transcript")
    term.key("Enter")
    records = term.wait("compact plugin notices and summaries", lambda s: (
        "pty-message-padded-start …" in s and "pty-entry-plain-start …" in s
    ))
    assert "Warning: pty-plugin-warning" in records and "Error: pty-plugin-error" in records, records
    assert "pty-entry-plain-end" not in records and "pty-message-padded-end" not in records, records
    row, line = next((i, l) for i, l in enumerate(records.splitlines(), 1) if "pty-entry-plain-start" in l)
    term.click(line.index("pty-entry-plain-start") + 2, row)
    term.wait("individual plugin entry expands", lambda s: "pty-entry-plain-end" in s)
    term.type("/new")
    term.key("Enter")
    wait_for_welcome(term)
    term.type("/resume")
    term.key("Enter")
    term.wait("compact session listed", lambda s: "Resume Session" in s and SESSION_NAME in s)
    term.key("Enter")
    restored = term.wait("compact session restored", lambda s: "Resumed session" in s and plugin_summary in s)
    assert restored.count(plugin_summary) == 1 and "pty-tool-plain" not in restored, restored
    assert restored.count("pty-entry-plain-start") == 1 and "pty-entry-plain-end" not in restored, restored
    print("PASS compact mixed tools, native plugins, thinking, mouse, error, theme, toggle, reload and resume", flush=True)


def verify_compact(pi, tmux):
    for verify_scenario in (verify_compact_categories, verify_compact_grouping):
        with terminal(pi, tmux, EXTENSION, prepare=configure_compact_mode, compact_tools=True, plugin_transcript=True, skill=True) as term:
            verify_scenario(term)


def main():
    parser = argparse.ArgumentParser(description=__doc__, epilog="Set SLATE_EXTENSION to test another extension entrypoint.")
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--plugin-transcript", action="store_true", help="Run only the plugin transcript scenario")
    options.add_argument("--render-hooks", action="store_true", help="Run only the interactive tool render scenario")
    options.add_argument("--probe-hooks", action="store_true", help="Print render-hook checks and raw ANSI rows without failing on visual mismatches")
    options.add_argument("--git-header", action="store_true", help="Run only the Git header scenario")
    options.add_argument("--sticky-statusline", action="store_true", help="Run only the sticky prompt and statusline scenario")
    options.add_argument("--ui-audit", action="store_true", help="Run only the welcome and editor audit scenarios")
    options.add_argument("--scenario", choices=("skill", "title", "compact"), help="Run only the selected scenario")
    args = parser.parse_args()
    pi = executable(os.environ.get("PI_BIN", "pi"))
    tmux = executable("tmux")
    version = subprocess.check_output([pi, "--version"], text=True, timeout=10).strip()
    if version not in ("1.8.0", "1.11.0"):
        raise SystemExit(f"These tests require Pi 1.8.0 or 1.11.0, found {version}")
    if not EXTENSION.is_file():
        raise SystemExit(f"Extension entrypoint is missing: {EXTENSION}")
    if args.render_hooks or args.probe_hooks:
        verify_render_hooks(pi, tmux, probe=args.probe_hooks)
        return
    if args.git_header:
        verify_git_header(pi, tmux)
        return
    if args.sticky_statusline:
        with terminal(pi, tmux, EXTENSION, workspace_name="workspace-sticky-fixture") as term:
            verify_sticky_and_statusline(term)
        return
    if args.scenario == "title":
        verify_titles(pi, tmux)
        return
    if args.scenario == "compact":
        verify_compact(pi, tmux)
        return
    if args.scenario == "skill":
        with terminal(pi, tmux, None, mode="regular", package=PROJECT, skill=True) as term:
            verify_skill(term)
        with terminal(pi, tmux, EXTENSION, skill=True) as term:
            verify_skill(term)
        return
    if args.ui_audit:
        with terminal(pi, tmux, EXTENSION, prepare=configure_welcome_remaps) as term:
            verify_welcome_remaps(term)
        with terminal(pi, tmux, EXTENSION) as term:
            verify_short_command_menu(term)
            verify_nine_column_draft(term)
        with terminal(pi, tmux, EXTENSION, mode="regular") as term:
            verify_regular_hints(term)
        return
    verify_plugin_transcript(pi, tmux)
    if args.plugin_transcript:
        return
    verify_render_hooks(pi, tmux)
    verify_titles(pi, tmux)
    verify_git_header(pi, tmux)
    with terminal(pi, tmux, EXTENSION, workspace_name="workspace-sticky-fixture") as term:
        verify_sticky_and_statusline(term)
    with terminal(pi, tmux, EXTENSION) as term:
        verify_welcome(term)
        verify(term)
        verify_palette(term)
    with terminal(pi, tmux, EXTENSION, prepare=configure_welcome_remaps) as term:
        verify_welcome_remaps(term)
    with terminal(pi, tmux, None, mode="regular", package=PROJECT, skill=True) as term:
        verify_regular(term)
        verify_regular_hints(term)
        verify_skill(term)
    with terminal(pi, tmux, EXTENSION, skill=True) as term:
        verify_skill(term)
    with terminal(pi, tmux, EXTENSION) as term:
        verify_short_command_menu(term)
        verify_nine_column_draft(term)
        verify_clipped_editor(term)
    with terminal(pi, tmux, EXTENSION, reasoning=True) as term:
        verify_reasoning(term)
    with terminal(pi, tmux, EXTENSION, reasoning=True, mode="regular") as term:
        verify_regular_reasoning(term)
    verify_compact(pi, tmux)


if __name__ == "__main__":
    main()
