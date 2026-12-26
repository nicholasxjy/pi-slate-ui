"""Measure key-to-visible-draft latency in the offline Pi PTY, without a polling delay."""

import math
import os
import select
import statistics
import time

from miniterm import PiPtySession, PROJECT


def measure_draft(session, draft):
    samples = []
    prefix = ""
    for char in draft:
        prefix += char
        start = time.perf_counter()
        session.send(char.encode())
        while True:
            remaining = 2 - (time.perf_counter() - start)
            if remaining <= 0 or not select.select([session.master], [], [], remaining)[0]:
                raise AssertionError(f"Missing draft {prefix!r}\n{session.term.text()}")
            try:
                chunk = os.read(session.master, 65536)
            except OSError as exc:
                raise AssertionError(f"PTY read failed waiting for {prefix!r}: {exc}\n{session.term.text()}") from exc
            if not chunk:
                raise AssertionError(f"PTY closed waiting for {prefix!r}\n{session.term.text()}")
            session.term.feed(chunk)
            if any("❯" in row and prefix in row for row in session.term.lines()):
                samples.append((time.perf_counter() - start) * 1000)
                break
    session.send(b"\x15")
    session.wait("clear draft", lambda term: any(row.strip() == "❯" for row in term.lines()))
    return samples


def main():
    pi = os.environ.get("PI_BIN") or str(PROJECT / "node_modules" / ".bin" / "pi")
    draft = "review-the-updated-terminal-layout-please"
    with PiPtySession(pi, cols=100, rows=40, editor_padding_x=3) as session:
        session.wait("welcome", lambda term: "Resume session" in term.text() and "❯" in term.text())
        measure_draft(session, draft)
        samples = sorted(ms for _ in range(5) for ms in measure_draft(session, draft))
    p95 = samples[math.ceil(0.95 * len(samples)) - 1]
    print(f"PTY input ({len(samples)} keys): p50 {statistics.median(samples):.3f} ms, p95 {p95:.3f} ms")


if __name__ == "__main__":
    main()
