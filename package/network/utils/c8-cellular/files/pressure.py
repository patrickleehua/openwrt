"""Only discretionary C8 work reads this signal. No changes to network state."""
import collections
from pathlib import Path
import time

INTERVAL = 10
HISTORY = 180
STATE = Path("/var/run/c8-cellular/memory")
ZRAM = Path("/sys/block/zram0/mm_stat")


class Pressure:
    def __init__(self):
        self.level = self.good = 0
        self.samples = collections.deque(maxlen=HISTORY)

    def update(self, free, psi):
        # MemAvailable in KiB; PSI full avg10 in percent. Escalate immediately.
        wanted = 2 if free < 48*1024 or psi >= 5 else int(free < 80*1024 or psi >= 1)
        if wanted >= self.level:
            self.level, self.good = wanted, 0
        elif free >= (64 if self.level == 2 else 96)*1024 and psi < (2 if self.level == 2 else .5):
            self.good += 1
            if self.good >= 3:
                self.level -= 1
                self.good = 0
        else:
            self.good = 0
        return self.level

    def snapshot(self):
        info = {}
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                if k in ("MemAvailable", "SwapTotal", "SwapFree"):
                    info[k] = int(v.split()[0])
        psi = 0.0
        try:
            for line in Path("/proc/pressure/memory").read_text().splitlines():
                if line.startswith("full "):
                    psi = float(line.split()[1].partition("=")[2])
        except (OSError, ValueError, IndexError):
            pass
        try:
            orig, compressed, physical = (int(x)//1024 for x in ZRAM.read_text().split()[:3])
        except (OSError, ValueError):
            orig = compressed = physical = 0
        avail = info["MemAvailable"]
        level = self.update(avail, psi)
        self.samples.append([int(time.time()), level, avail, psi, info.get("SwapTotal", 0)-info.get("SwapFree", 0),
                             orig, compressed, physical])
        return dict(level=level, mono=time.monotonic(),
                    columns="epoch level available_KiB full10_pct swap_KiB orig_KiB compressed_KiB zram_RAM_KiB",
                    samples=list(self.samples))


def level():
    # A missing or stale sampler must never permanently block requests.
    try:
        import json
        with STATE.open() as f:
            state = json.load(f)
        if 0 <= time.monotonic()-state["mono"] < 4*INTERVAL and state["level"] in (1, 2):
            return state["level"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return 0
