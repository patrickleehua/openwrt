import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import extras
import nat6
import optimizer
import pressure
import ttl


class TestPressure(unittest.TestCase):
    def test_enter_fast_exit_slow_with_hysteresis(self):
        p = pressure.Pressure()
        levels = [p.update(k*1024, 0) for k in (100, 79, 45, 70, 63, 65, 65, 65, 95, 98, 98, 98)]
        self.assertEqual(levels, [0,1,2,2,2,2,2,1,1,1,1,0])
        self.assertEqual(p.update(128*1024, 5), 2)
        self.assertEqual(p.update(128*1024, 3), 2)

    def test_missing_corrupt_or_stale_sample(self):
        with tempfile.TemporaryDirectory() as td, patch.object(pressure, 'STATE', Path(td)/'status'):
            self.assertEqual(pressure.level(), 0)
            pressure.STATE.write_text('{')
            self.assertEqual(pressure.level(), 0)
            for age, expected in ((0,2),(50,0)):
                pressure.STATE.write_text(json.dumps(dict(mono=time.monotonic()-age,level=2)))
                self.assertEqual(pressure.level(), expected)

    def test_history_is_bounded_and_reports_physical_zram(self):
        with tempfile.TemporaryDirectory() as td, patch.object(pressure, 'ZRAM', Path(td)/'stat'):
            pressure.ZRAM.write_text('1048576 204800 262144 0 0 0')
            p = pressure.Pressure()
            for _ in range(pressure.HISTORY+5):
                snap = p.snapshot()
            self.assertEqual(len(snap['samples']), pressure.HISTORY)
            self.assertEqual(snap['samples'][-1][-3:], [1024,200,256])

    def test_optional_work_waits(self):
        with patch.object(pressure, 'level', return_value=1):
            self.assertIn("内存", optimizer.speed_allowed({}, 0))
        e = Mock(settings=dict(wifi_enabled=True), placing=False, wifi_job=None, next_wifi=0, wifi_inline=True)
        with patch.object(pressure, 'level', return_value=2), patch.object(optimizer, 'measure_wifi') as scan:
            optimizer.Engine.wifi_step(e, 1000, 1000)
            scan.assert_not_called()
            self.assertEqual(e.next_wifi, 1030)
        with patch.object(pressure, 'level', return_value=0), patch.object(optimizer, 'measure_wifi') as scan:
            optimizer.Engine.wifi_step(e, 1031, 1031)
            scan.assert_called_once()

    def test_stop_wins_against_pending_tick(self):
        for module in (ttl, nat6):
            with tempfile.TemporaryDirectory() as td, patch.object(module, 'RUN', Path(td)), patch.object(module,'reconcile') as change:
                module.apply('periodic', {})
                change.assert_not_called()

    def test_slow_forwarding_does_not_hold_other_workers(self):
        stop, entered, done = threading.Event(), threading.Event(), threading.Event()
        def stall(event):
            entered.set()
            event.wait(5)
            done.set()
        with tempfile.TemporaryDirectory() as td, patch.object(extras,'RUN',Path(td)), \
                patch.object(extras,'forward_monitor', side_effect=stall), patch.object(extras,'put') as publish, \
                patch.object(ttl,'apply') as first, patch.object(nat6,'apply') as second:
            for n in ('nat6','ttl'):
                (Path(td)/(n+'.on')).touch()
            try:
                extras.background(stop)
                self.assertTrue(entered.wait(2))
                deadline = time.monotonic()+2
                while not (publish.called and first.called and second.called) and time.monotonic()<deadline:
                    time.sleep(.01)
                self.assertTrue(publish.called and first.called and second.called)
                self.assertFalse(done.is_set())
            finally:
                stop.set()
                done.wait(1)
