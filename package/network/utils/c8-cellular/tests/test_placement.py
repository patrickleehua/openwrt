"""Placement maths: chain parsing, rotation fit and spot comparison, without a modem."""
import math
import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import placement as p


def rotation_samples(best_deg, amplitude, seconds=24.0, turns=1, rate=4, noise=0.0, seed=1):
    rng = random.Random(seed)
    samples = []
    for i in range(int(seconds * rate) + 1):
        t = i / rate
        theta = math.radians(360 * turns * t / seconds)
        value = -95 + amplitude * math.cos(theta - math.radians(best_deg)) + rng.gauss(0, noise)
        samples.append(dict(t=1000 + t, metric=value))
    return samples


class PlacementTests(unittest.TestCase):
    def test_qrsrp_chains_and_metric(self):
        chains = p.parse_qrsrp(["+QRSRP: -95,-97,-140,-32768,LTE", "-88,-90,-92,-94,NR5G", "garbage"])
        self.assertEqual(chains, {"LTE": [-95, -97], "NR5G": [-88, -90, -92, -94]})
        self.assertEqual(p.antenna_metric(chains), -91.0)
        self.assertIsNone(p.antenna_metric({}))
        self.assertEqual(p.parse_qrsrp(["-140,-140,-140,-140,NR5G"]), {})

    def test_scores_are_bounded_and_monotonic(self):
        self.assertEqual(p.live_score(30, -70), 100.0)
        self.assertEqual(p.live_score(-20, -140), 0.0)
        self.assertGreater(p.live_score(15, -90), p.live_score(5, -90))
        self.assertIsNone(p.live_score(None, None))
        self.assertAlmostEqual(p.signal_score(rsrp=-70), 1.0)
        self.assertGreater(p.signal_score(10, -90, -10), p.signal_score(0, -100, -14))

    def test_time_based_rotation_recovers_direction(self):
        samples = rotation_samples(120, 4, noise=0.5)
        result = p.rotation_result(samples, 1000, 1024, turns=1)
        self.assertTrue(result["ok"])
        self.assertEqual(result["source"], "time")
        self.assertLess(p.circular_gap(result["best_deg"], 120), 10)
        self.assertTrue(result["significant"])
        self.assertIn(f"转约 {result['best_deg']}°", result["advice"])

    def test_two_turns_check_consistency(self):
        result = p.rotation_result(rotation_samples(300, 3, seconds=48, turns=2, noise=0.3), 1000, 1048, turns=2)
        self.assertTrue(result["consistent"])
        self.assertLess(p.circular_gap(result["best_deg"], 300), 10)
        flat = p.rotation_result(rotation_samples(0, 0, seconds=48, turns=2, noise=1.5, seed=7), 1000, 1048, turns=2)
        self.assertTrue(flat["ok"])
        self.assertFalse(flat["significant"])
        self.assertIn("换位置", flat["advice"])

    def test_phone_headings_unwrap_and_direction(self):
        # The phone reports alpha decreasing through 0 -> 359 (counter-clockwise readings).
        headings = [[ms, (90 - 360 * ms / 24000) % 360] for ms in range(0, 24001, 500)]
        track = p.unwrap_headings(headings)
        self.assertAlmostEqual(track[-1][1], 360, delta=1)
        samples = rotation_samples(200, 4, noise=0.2)
        result = p.rotation_result(samples, 1000, 1024, turns=1, headings=headings)
        self.assertEqual(result["source"], "phone")
        self.assertLess(p.circular_gap(result["best_deg"], 200), 10)

    def test_short_or_partial_rotation_is_rejected(self):
        self.assertFalse(p.rotation_result(rotation_samples(0, 3)[:5], 1000, 1024)["ok"])
        partial = [[ms, ms / 24000 * 180] for ms in range(0, 24001, 500)]
        result = p.rotation_result(rotation_samples(0, 3), 1000, 1024, headings=partial)
        # Half a turn from the phone falls back to the time estimate, which still covers a full turn.
        self.assertEqual(result["source"], "time")

    def test_spot_summary_and_comparison(self):
        rows = [dict(t=2000 + i, score=60 + (i % 2), rsrp=-95, sinr=10, metric=-96) for i in range(10)]
        first = p.spot_summary(rows, 2009)
        self.assertEqual((first["score"], first["n"]), (60.5, 10))
        self.assertIsNone(p.spot_summary(rows[:3], 2002))
        history = [dict(first, label="桌面", **p.compare_spot(first, []))]
        self.assertEqual(history[0]["verdict"], "first")
        better = dict(first, score=70.0)
        self.assertEqual(p.compare_spot(better, history)["verdict"], "better")
        history.append(dict(better, label="窗边", **p.compare_spot(better, history)))
        same = dict(first, score=69.0)
        self.assertEqual(p.compare_spot(same, history)["verdict"], "same")
        history.append(dict(same, label="窗边左", **p.compare_spot(same, history)))
        worse = dict(first, score=60.0)
        verdict = p.compare_spot(worse, history)
        self.assertEqual(verdict["verdict"], "worse")
        self.assertIn("窗边", verdict["advice"])
        history.append(dict(worse, label="墙角", **verdict))
        stop = p.compare_spot(dict(first, score=61.0), history)
        self.assertEqual(stop["streak"], 3)
        self.assertIn("回到最佳位置「窗边」", stop["advice"])


if __name__ == "__main__":
    unittest.main()
