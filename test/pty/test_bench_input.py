"""Regression checks for failures in the offline input benchmark."""

import errno
import unittest
from unittest.mock import Mock, patch

from bench_input import main, measure_draft
from miniterm import PROJECT, MiniTerm


class BenchmarkInputTests(unittest.TestCase):
    def test_closed_pty_reports_the_last_screen_without_polling_again(self):
        for end in (b"", OSError(errno.EIO, "PTY closed")):
            with self.subTest(end=end):
                session = Mock(master=4, term=MiniTerm(40, 2))
                with (
                    patch("bench_input.select.select", return_value=([session.master], [], [])),
                    patch("bench_input.os.read", side_effect=[b"fixture exited", end]) as read,
                    self.assertRaisesRegex(AssertionError, r"(?s)'x'.*fixture exited"),
                ):
                    measure_draft(session, "x")
                self.assertEqual(read.call_count, 2)

    def test_pi_bin_defaults_only_for_an_empty_override(self):
        local = str(PROJECT / "node_modules" / ".bin" / "pi")
        for override, expected in (("", local), ("/custom/pi", "/custom/pi")):
            with (
                self.subTest(override=override),
                patch.dict("os.environ", {"PI_BIN": override}),
                patch("bench_input.PiPtySession") as session,
                patch("bench_input.measure_draft", return_value=[1.0]),
                patch("builtins.print"),
            ):
                main()
                self.assertEqual(session.call_args.args[0], expected)


if __name__ == "__main__":
    unittest.main()
