#!/usr/bin/env python3
"""Design-system invariant verifier for pi-slate-ui (OKLCH/APCA/256/CVD + live PTY layout)."""

import argparse
import json
import math
import os
import shutil
import time
from pathlib import Path

from miniterm import PROJECT, PiPtySession, assert_cells, display_width

SCHEMA_PATH = PROJECT / "node_modules" / "@earendil-works" / "pi-coding-agent" / "schemas" / "theme.schema.json"
DARK_THEME_PATH = PROJECT / "themes" / "slate-dark.json"
LIGHT_THEME_PATH = PROJECT / "themes" / "slate-light.json"

COMPACT_SUCCESS = "│ ✓ Read · 3× Bash · Code Mode"
CUBE = [0, 95, 135, 175, 215, 255]
XTERM_256 = [(r, g, b) for r in CUBE for g in CUBE for b in CUBE] + [(8 + i * 10,) * 3 for i in range(24)]


def hex_to_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


def srgb_to_lin(c: int) -> float:
    x = c / 255.0
    return x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4


def apca_lc(fg: tuple[int, int, int], bg: tuple[int, int, int]) -> float:
    def y_apca(rgb: tuple[int, int, int]) -> float:
        r, g, b = ((c / 255.0) ** 2.4 for c in rgb)
        y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
        return y if y >= 0.022 else y + (0.022 - y) ** 1.414

    txt_y, bg_y = y_apca(fg), y_apca(bg)
    if abs(bg_y - txt_y) < 0.0005:
        return 0.0
    if bg_y > txt_y:
        sapc = (bg_y ** 0.56 - txt_y ** 0.57) * 1.14
        return 0.0 if sapc < 0.1 else (sapc - 0.027) * 100.0
    sapc = (bg_y ** 0.65 - txt_y ** 0.62) * 1.14
    return 0.0 if sapc > -0.1 else (sapc + 0.027) * 100.0


def quantize_256(rgb: tuple[int, int, int]) -> tuple[int, int, int]:
    return min(XTERM_256, key=lambda c: sum((a - b) ** 2 for a, b in zip(rgb, c)))


def simulate_cvd(rgb: tuple[int, int, int], kind: str) -> tuple[int, int, int]:
    r, g, b = (srgb_to_lin(c) for c in rgb)

    def to_srgb(v: float) -> int:
        v = max(0.0, min(1.0, v))
        return int(round((12.92 * v if v <= 0.0031308 else 1.055 * (v ** (1 / 2.4)) - 0.055) * 255))

    if kind == "protanopia":
        return (to_srgb(0.567 * r + 0.433 * g), to_srgb(0.558 * r + 0.442 * g), to_srgb(0.242 * g + 0.758 * b))
    return (to_srgb(0.625 * r + 0.375 * g), to_srgb(0.700 * r + 0.300 * g), to_srgb(0.300 * g + 0.700 * b))


def verify_static_theme_science():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    required = schema["properties"]["colors"]["required"]
    allowed = set(schema["properties"]["colors"]["properties"].keys())

    configs = [
        ("slate-dark", DARK_THEME_PATH, "dark", hex_to_rgb("#121418")),
        ("slate-light", LIGHT_THEME_PATH, "light", hex_to_rgb("#FAFAF8")),
    ]
    for name, path, appearance, canvas in configs:
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["name"] == name, data
        assert data["appearance"] == appearance, data
        colors = data["colors"]
        for req in required:
            assert req in colors, f"{name} missing required token {req}"
        for k in colors:
            assert k in allowed, f"{name} unknown token {k}"

        def lc(tok: str) -> float:
            return abs(apca_lc(hex_to_rgb(colors[tok]), canvas))

        def lc256(tok: str) -> float:
            return abs(apca_lc(quantize_256(hex_to_rgb(colors[tok])), quantize_256(canvas)))

        # Tier 1 >= 75
        for tok in ("text", "userMessageText", "toolTitle", "mdHeading"):
            assert lc(tok) >= 75.0, f"{name}.{tok} Tier 1 APCA={lc(tok):.1f} < 75"

        # Markdown and code should still have structure without hue.
        assert lc("mdHeading") > lc("mdCode") + 5, f"{name}: heading and inline code too close"
        code_tokens = ("syntaxKeyword", "syntaxFunction", "syntaxType", "syntaxString", "syntaxNumber")
        for tok in ("mdCode", "mdLink", "mdCodeBlock", *code_tokens):
            assert lc(tok) >= 60, f"{name}.{tok} APCA={lc(tok):.1f} < 60"
        assert 49 <= lc("syntaxComment") < lc("syntaxKeyword") - 5, f"{name}: code comment contrast"

        # Tier 2 in [49, 72] (allow slight light-mode perceptual headroom up to 72 while strictly below Tier 1)
        for tok in ("toolOutput", "thinkingText", "accent", "customMessageLabel", "success", "error", "warning"):
            val = lc(tok)
            assert 49.0 <= val <= 72.0, f"{name}.{tok} Tier 2 APCA={val:.1f} out of [49, 72]"
            assert val < lc("text") - 15.0, f"{name}.{tok} must separate cleanly from Tier 1 text"

        # Tier 3 in [30, 51] and strictly below Tier 2 toolOutput
        for tok in ("muted", "dim"):
            val = lc(tok)
            assert 30.0 <= val <= 51.0, f"{name}.{tok} Tier 3 APCA={val:.1f} out of [30, 51]"
            assert val < lc("toolOutput") - 12.0, f"{name}.{tok} must separate cleanly from Tier 2"
        assert lc("muted") > lc("dim") + 5.0, f"{name}: muted must contrast more than dim"
        for stronger, weaker in (("toolOutput", "thinkingText"), ("thinkingText", "muted"), ("error", "success")):
            assert lc(stronger) > lc(weaker) + 5, f"{name}: {stronger} and {weaker} too close"

        # Expanded diff rows use toolOutput over the actual addition/deletion bands.
        for bg in ("toolPendingBg", "toolSuccessBg", "toolErrorBg"):
            val = abs(apca_lc(hex_to_rgb(colors["toolOutput"]), hex_to_rgb(colors[bg])))
            assert val >= 49, f"{name}.toolOutput on {bg} APCA={val:.1f} < 49"

        # Chrome borders < 31
        for tok in ("border", "borderMuted"):
            assert lc(tok) < 31.0, f"{name}.{tok} chrome APCA={lc(tok):.1f} >= 31"

        # 256-color quantization must preserve strict monotonic ordering
        assert lc256("text") > lc256("toolOutput") > lc256("muted") > lc256("dim"), (
            f"{name} 256-color hierarchy inversion: "
            f"text={lc256('text'):.1f}, toolOutput={lc256('toolOutput'):.1f}, "
            f"muted={lc256('muted'):.1f}, dim={lc256('dim'):.1f}"
        )

        for kind in ("deuteranopia", "protanopia"):
            added = simulate_cvd(hex_to_rgb(colors["toolDiffAdded"]), kind)
            removed = simulate_cvd(hex_to_rgb(colors["toolDiffRemoved"]), kind)
            dist = math.dist(added, removed)
            assert dist >= 100.0, f"{name} {kind} diff separation {dist:.1f} < 100"
    print("PASS: static OKLCH / APCA / 256-color / CVD invariants")


def verify_compact_256(pi_bin: str, light: bool):
    # Pi's cube/grayscale selection differs from nearest RGB. Measure the SGR
    # actually received by a terminal with the palette's reference background.
    canvas = hex_to_rgb("#FAFAF8" if light else "#121418")
    with PiPtySession(pi_bin, cols=80, rows=40, light_terminal=light, truecolor=False, settings={"compact": True}) as cp:
        cp.wait("compact 256 welcome", lambda t: "Resume session" in t.text())
        cp.send(b"PTY exercise \xe7\x95\x8c\xe4\xb8\xad\xe8\xaa\x9e\r")
        cp.wait("compact reply", lambda t: "PTY fixture finished" in t.text())
        cp.send(b"PTY exercise edit and error\r")
        cp.wait("compact edit", lambda t: "Heading One" in t.text() and "+2 -1" in t.text())

        def indexed(value):
            assert value and value.startswith("idx:"), value
            index = int(value[4:])
            assert 16 <= index < 256, value
            return XTERM_256[index - 16]

        def contrast(span):
            _, fg, bg, _ = cp.term.find_span(span)[2][0]
            return abs(apca_lc(indexed(fg), indexed(bg) if bg else canvas))

        body, diff, summary = map(contrast, ("PTY fixture finished", "+2 -1", "3× Bash"))
        assert diff > summary + 5, (light, diff, summary)
        roles = {s: indexed(cp.term.find_span(s)[2][0][1]) for s in ("Heading One", "arg", "guide", "number")}
        assert len(set(roles.values())) == len(roles), (light, roles)
        assert contrast("// limit") >= 49, (light, contrast("// limit"))

        cp.send(b"\x0f")
        cp.wait("expanded diff", lambda t: "beta-edited" in t.text() and "delta" in t.text())
        removed = cp.term.find_span("beta")[2][0][2]
        added = cp.term.find_span("delta")[2][0][2]
        assert indexed(removed) != indexed(added), (light, removed, added)
        for span in ("beta", "delta"):
            assert contrast(span) >= 49, (light, span, contrast(span))
        cp.send(b"\x0f")
        cp.wait("folded diff", lambda t: "+2 -1" in t.text() and "beta-edited" not in t.text())

        (cp.ws / "pty-shell-wave.sh").write_text(
            'if [ "$1" = shell ]; then exit 2; fi\n'
            'for i in $(seq 1 100); do [ -e release ] && exit 0; sleep 0.05; done\n',
            encoding="utf-8",
        )
        cp.send(b"PTY exercise title\r")
        try:
            cp.wait("partial failure stays visible", lambda t: "1 running · ✗ 1 failed" in t.text())
            live = contrast("1 running")
            assert body > live > diff, (light, body, live, diff)
            assert cp.term.find_row("❯") == cp.term.rows - 4, cp.term.text()
        finally:
            (cp.ws / "release").touch()
        cp.wait("parallel work settled", lambda t: "Bash · Code Mode · ✗ 1 failed" in t.text())
        cp.send(b"PTY title thinking\r")
        cp.wait("live thought", lambda t: "Thinking…" in t.text())
        thought = contrast("Thinking…")
        assert live > thought > diff, (light, live, thought, diff)
        (cp.ws / "title-thinking.done").touch()


def verify_live_pty_invariants(pi_bin: str):
    dark = json.loads(DARK_THEME_PATH.read_text(encoding="utf-8"))["colors"]
    light = json.loads(LIGHT_THEME_PATH.read_text(encoding="utf-8"))["colors"]

    def check_link(term, palette):
        assert_cells(term.find_span("read guide")[2], fg=palette["mdLink"], underline=True, label="link label")
        assert_cells(term.find_span("guide")[2], bold=True, label="emphasis inside link")
        assert_cells(term.find_span("arg")[2], fg=palette["mdCode"], underline=True, label="code inside link")
        assert_cells(term.find_span("after link")[2], fg=palette["text"], underline=False, label="text after link")

    # 1. Fullscreen breakpoints + native background inheritance + chrome height budget + statusline degradation
    with PiPtySession(pi_bin, cols=100, rows=40) as p:
        p.wait("welcome", lambda t: "Resume session" in t.text() and "PTY Model" in t.text())

        # Native terminal background must be inherited (no forced fullscreen bg paint)
        empty_cells = [c for row in p.term.grid for c in row if c[0] == " " and c[2] is not None]
        assert not empty_cells, f"Expected inherited terminal bg (None), found painted bg cells: {empty_cells[:5]}"

        # Run a multi-tool turn (Read, Silent Bash, Bash, Codemode) -> settles with quiet 1-line tools
        p.send(b"PTY exercise \xe7\x95\x8c\xe4\xb8\xad\xe8\xaa\x9e\r")
        p.wait("settled turn", lambda t: "PTY fixture finished" in t.text() and "Worked for" in t.text())

        # Also run a turn with Edit + Bash error (Tier 1 error must stay expanded on bold ┃ rail)
        p.send(b"PTY exercise edit and error\r")
        p.wait("error turn", lambda t: "Heading One" in t.text() and "Command exited with code 2" in t.text() and "Worked for" in t.text())
        check_link(p.term, dark)

        # Verify unified left alignment & attention tiers at 100x40
        lines = p.term.lines()
        for row_idx, line in enumerate(lines):
            assert display_width(line) <= 100, f"row {row_idx} width overflow: {line!r}"

        # Completed non-error Edit tool folds to 1 quiet muted row on │ rail
        r_edit, c_edit, edit_cells = p.term.find_span("│ ✓ Edit sample.txt")
        assert c_edit == 2, f"Edit rail expected at col 2, got {c_edit}: {lines[r_edit]!r}"
        assert_cells(edit_cells[2:3], fg=dark["success"], label="edit checkmark")
        assert_cells(edit_cells[4:], fg=dark["muted"], label="folded edit text")

        # Failed Bash stays expanded with bold ┃ error rail and error color
        r_err, c_err, err_cells = p.term.find_span("┃ ✗ Ran Fail fixture command")
        assert c_err == 2, f"Bash error rail expected at col 2, got {c_err}"
        assert_cells(err_cells[0:1], fg=dark["error"], label="error rail ┃")
        assert_cells(err_cells[2:3], fg=dark["error"], label="error glyph ✗")
        assert "oops" in p.term.text(), "Failed Bash stderr must remain visible without expanding"

        # Fixed chrome budget at 40 rows: 0 topbar + 3 editor + 2 statusline = 5 rows max
        editor_top = max(i for i, l in enumerate(lines) if "────" in l and i < len(lines) - 3)
        chrome_rows = len(lines) - editor_top
        assert chrome_rows <= 5, f"Fixed chrome used {chrome_rows} rows at 40h (budget <= 5):\n" + "\n".join(lines[-8:])

        # Sweep all width/height breakpoints cleanly via resize
        for cols, rows in [(120, 40), (80, 40), (60, 24), (38, 24), (38, 14)]:
            p.resize(cols, rows)
            p.wait(
                f"resize {cols}x{rows}",
                lambda t, c=cols, r=rows: t.rows == r and t.cols == c and "PTY Model" in "\n".join(t.lines()[-2:]) and any("────" in l for l in t.lines()),
            )
            time.sleep(0.15)
            p.wait("stable frame", lambda t: any("────" in l for l in t.lines()))
            cur_lines = p.term.lines()
            assert len(cur_lines) == rows
            for idx, l in enumerate(cur_lines):
                assert display_width(l) <= cols, f"{cols}x{rows} row {idx} overflow: {l!r}"
            # Verify statusline at bottom row(s)
            bottom_text = "\n".join(cur_lines[-2:])
            assert "PTY Model" in bottom_text, f"Model missing from statusline at {cols}x{rows}:\n{bottom_text}"
            if rows < 18:
                # At 14 rows, Row 1 collapses so editor bottom hairline sits directly above Row 2
                assert "────" in cur_lines[-2] and "PTY Model" in cur_lines[-1], (
                    f"14-row viewport should collapse Row 1 and show model on bottom row: {cur_lines[-3:]}"
                )

        # Switch to Light theme and verify Tier 1 / Tier 3 colors live
        p.resize(100, 40)
        time.sleep(0.15)
        p.send(b"/ui-theme light\r")
        p.wait("light theme applied", lambda t: t.find_span("Heading One")[2][0][1] == light["mdHeading"])
        check_link(p.term, light)
        _, _, light_edit = p.term.find_span("│ ✓ Edit sample.txt")
        assert_cells(light_edit[4:], fg=light["muted"], label="light folded edit")

        # Switch to system fallback theme
        p.send(b"/ui-theme auto\r")
        p.wait("system theme applied", lambda t: "Heading One" in t.text())

    # 2. Regular mode smoke invariant
    with PiPtySession(pi_bin, cols=80, rows=24, mode="regular") as reg:
        reg.wait("regular start", lambda t: "Pi " in t.text() and "PTY Model" in t.text())
        for idx, l in enumerate(reg.term.lines()):
            assert display_width(l) <= 80, f"regular row {idx} overflow"

    # 3. Compact mode invariants (settings.json "compact": true + live /ui-compact toggle + regular mode)
    with PiPtySession(pi_bin, cols=100, rows=40, settings={"compact": True}) as cp:
        cp.wait("compact welcome", lambda t: "Resume session" in t.text() and "PTY Model" in t.text())
        empty_cells = [c for row in cp.term.grid for c in row if c[0] == " " and c[2] is not None]
        assert not empty_cells, f"Compact mode painted bg cells: {empty_cells[:5]}"

        cp.send(b"PTY exercise \xe7\x95\x8c\xe4\xb8\xad\xe8\xaa\x9e\r")
        cp.wait("compact settled turn", lambda t: "PTY fixture finished" in t.text() and COMPACT_SUCCESS in t.text())
        r_cmds, c_cmds, cmd_cells = cp.term.find_span(COMPACT_SUCCESS)
        assert c_cmds == 2, f"Compact group rail expected at col 2, got {c_cmds}"
        assert "Read sample.txt" not in cp.term.text() and "Worked for" not in cp.term.text(), cp.term.text()
        assert_cells(cmd_cells[0:1], fg=dark["borderMuted"], label="compact group rail │")
        assert_cells(cmd_cells[2:3], fg=dark["dim"], label="compact group check ✓")
        assert_cells(cmd_cells[4:], fg=dark["dim"], label="compact group label")
        assert r_cmds == cp.term.find_row("PTY exercise") + 1, cp.term.text()
        assert_cells(cp.term.find_span("PTY fixture finished")[2], fg=dark["text"], label="compact answer")
        for cols, rows, gap in [(38, 14, 0), (38, 24, 1), (100, 40, 1)]:
            cp.resize(cols, rows)
            cp.wait(f"compact reply {cols}x{rows}", lambda t: "PTY fixture finished" in t.text() and COMPACT_SUCCESS in t.text())
            r_cmds = cp.term.find_row(COMPACT_SUCCESS)
            r_finished = cp.term.find_row("PTY fixture finished")
            assert r_finished == r_cmds + 1 + gap, cp.term.text()
            if gap:
                assert not cp.term.lines()[r_finished - 1].strip(), cp.term.text()

        # Error turn folds edit + failed bash into one compact group row with error count on soft │ rail
        cp.send(b"PTY exercise edit and error\r")
        failure = "✗ 1 failed"
        categories = "Edit · Bash"
        summary = f"│ {categories} · 1 file changed +2 -1 · {failure}"
        cp.wait("compact error turn", lambda t: "Heading One" in t.text() and summary in t.text() and "Worked for" not in t.text())
        r_next = cp.term.find_row("PTY exercise edit and error")
        assert r_next == cp.term.find_row("PTY fixture finished") + 2 and not cp.term.lines()[r_next - 1].strip(), cp.term.text()
        r_err, c_err, err_cells = cp.term.find_span(summary)
        assert c_err == 2, f"Compact failed group rail expected at col 2, got {c_err}"
        assert_cells(err_cells[0:1], fg=dark["borderMuted"], label="compact failed group rail │")
        assert_cells(cp.term.find_span(categories, r_err)[2], fg=dark["dim"], label="compact failed group label")
        for total in ("+2", "-1"):
            assert_cells(cp.term.find_span(total, r_err)[2], fg=dark["muted"], label="quiet change totals")
        assert_cells(err_cells[-display_width(failure):], fg=dark["error"], bold=True, label="compact failure glyph and count")
        assert "oops" not in cp.term.text() and "Command exited with code 2" not in cp.term.text(), cp.term.text()

        # Breakpoint sweep in compact mode (include 38x30 so the failed group row stays visible in-viewport)
        for cols, rows in [(80, 24), (60, 24), (38, 30), (38, 24), (38, 14)]:
            cp.resize(cols, rows)
            cp.wait(
                f"compact resize {cols}x{rows}",
                lambda t, c=cols, r=rows: t.rows == r and t.cols == c and "PTY Model" in "\n".join(t.lines()[-2:]),
            )
            time.sleep(0.15)
            cur_lines = cp.term.lines()
            for idx, l in enumerate(cur_lines):
                assert display_width(l) <= cols, f"compact {cols}x{rows} row {idx} overflow: {l!r}"
            if (cols, rows) == (38, 30):
                assert f"+2 -1 · {failure}" in cp.term.text(), f"38x30 dropped changes or failure count:\n{cp.term.text()}"

        # Live /ui-compact off -> expands grouping & spacing immediately without /reload, then /ui-compact on re-folds
        def span_if_visible(term, top_needle, bot_needle):
            lines = term.lines()
            top = next((i for i, l in enumerate(lines) if top_needle in l), None)
            bot = next((i for i, l in enumerate(lines) if bot_needle in l), None)
            return None if top is None or bot is None else bot - top

        cp.resize(100, 55)
        time.sleep(0.15)
        cp.send(b"/ui-compact off\r")
        cp.wait(
            "compact off live",
            lambda t: "│ ✓ Code Mode" in t.text() and span_if_visible(t, "┃ ✗ Ran Fail fixture command", "Command exited with code 2") == 5,
        )
        cp.send(b"/ui-compact on\r")
        cp.wait(
            "compact on live",
            lambda t: COMPACT_SUCCESS in t.text() and summary in t.text() and "Command exited with code 2" not in t.text(),
        )

    with PiPtySession(pi_bin, cols=80, rows=24, mode="regular", settings={"compact": True}) as reg_cp:
        reg_cp.wait("compact regular start", lambda t: "Pi " in t.text() and "PTY Model" in t.text())
        for idx, l in enumerate(reg_cp.term.lines()):
            assert display_width(l) <= 80, f"compact regular row {idx} overflow"

    for light_terminal in (False, True):
        verify_compact_256(pi_bin, light_terminal)
    print("PASS: live PTY layout, native bg, chrome budget, statusline breakpoints, compact mode, and dark/light invariants")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--static-only", action="store_true")
    args = parser.parse_args()

    verify_static_theme_science()
    if args.static_only:
        return
    pi_bin = os.environ.get("PI_BIN") or shutil.which("pi")
    if not pi_bin:
        raise SystemExit("Pi binary not found in PATH (or set PI_BIN)")
    verify_live_pty_invariants(pi_bin)


if __name__ == "__main__":
    main()
