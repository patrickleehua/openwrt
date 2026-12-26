#!/usr/bin/python3
"""Pure helpers for the CPE placement aid: signal scores, rotation fit and spot comparison.

Nothing here touches the modem or the filesystem, so the maths can be checked offline.
"""
import math
import re
import statistics


def clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


def norm(value, low, high):
    return None if value is None else clamp((value - low) / (high - low))


def weighted(parts):
    known = [(weight, value) for weight, value in parts if value is not None]
    if not known:
        return None
    return sum(weight * value for weight, value in known) / sum(weight for weight, _ in known)


def signal_score(sinr=None, rsrp=None, rsrq=None):
    """Return 0..1 radio quality. SINR dominates; missing parts are left out of the weights."""
    return weighted([(0.5, norm(sinr, -10, 30)), (0.3, norm(rsrp, -125, -70)), (0.2, norm(rsrq, -20, -3))])


def live_score(sinr=None, rsrp=None):
    """Placement meter on a 0..100 scale: 0.6 x SINR + 0.4 x RSRP."""
    value = weighted([(0.6, norm(sinr, -10, 30)), (0.4, norm(rsrp, -125, -70))])
    return None if value is None else round(100 * value, 1)


def parse_qrsrp(lines):
    """Map each +QRSRP system mode to its valid per-chain RSRP values in dBm.

    Unused receive chains report -140 or -32768 and are dropped.
    """
    result = {}
    for line in lines:
        body = line.partition(":")[2] if line.startswith("+QRSRP") else line
        fields = [field.strip().strip('"') for field in body.split(",")]
        if len(fields) < 2 or not re.fullmatch(r"[A-Z0-9-]+", fields[-1]):
            continue
        chains = [int(field) for field in fields[:-1] if re.fullmatch(r"-?\d+", field)]
        valid = [value for value in chains if -140 < value < -20]
        if valid:
            result[fields[-1]] = valid
    return result


def antenna_metric(chains):
    """Mean RSRP over valid chains, preferring the NR measurement when both are present."""
    for mode in ("NR5G", "NR5G-SA", "NR5G-NSA", "LTE"):
        if chains.get(mode):
            return round(statistics.fmean(chains[mode]), 1)
    values = [v for chain in chains.values() for v in chain]
    return round(statistics.fmean(values), 1) if values else None


def solve3(matrix, vector):
    """Solve a 3x3 linear system with partial pivoting; None when singular."""
    rows = [list(map(float, row)) + [float(value)] for row, value in zip(matrix, vector)]
    for col in range(3):
        pivot = max(range(col, 3), key=lambda r: abs(rows[r][col]))
        if abs(rows[pivot][col]) < 1e-9:
            return None
        rows[col], rows[pivot] = rows[pivot], rows[col]
        for r in range(3):
            if r != col:
                factor = rows[r][col] / rows[col][col]
                rows[r] = [a - factor * b for a, b in zip(rows[r], rows[col])]
    return [rows[i][3] / rows[i][i] for i in range(3)]


def fit_harmonic(points):
    """Least-squares fit of y = a0 + a1 cos(theta) + b1 sin(theta).

    Returns the best heading phi (degrees along the turn), the amplitude in dB above
    the mean and the residual standard deviation.
    """
    if len(points) < 8:
        return None
    basis = [(1.0, math.cos(theta), math.sin(theta)) for theta, _ in points]
    normal = [[sum(b[i] * b[j] for b in basis) for j in range(3)] for i in range(3)]
    rhs = [sum(b[i] * y for b, (_, y) in zip(basis, points)) for i in range(3)]
    solution = solve3(normal, rhs)
    if solution is None:
        return None
    a0, a1, b1 = solution
    residuals = [y - (a0 + a1 * math.cos(t) + b1 * math.sin(t)) for t, y in points]
    sigma = math.sqrt(sum(r * r for r in residuals) / max(1, len(points) - 3))
    return dict(mean=a0, amplitude=math.hypot(a1, b1), phi=math.degrees(math.atan2(b1, a1)) % 360,
                sigma=sigma, n=len(points))


def unwrap_headings(headings):
    """Turn compass readings [(ms, degrees)] into cumulative turn progress in degrees.

    The sign is normalised so progress grows in whichever direction the user turned.
    """
    clean = sorted((float(ms), float(deg)) for ms, deg in headings
                   if all(isinstance(v, (int, float)) and math.isfinite(v) for v in (ms, deg)))
    if len(clean) < 2:
        return []
    progress, total, previous = [(clean[0][0], 0.0)], 0.0, clean[0][1]
    for ms, deg in clean[1:]:
        step = (deg - previous + 180) % 360 - 180
        total += step
        previous = deg
        progress.append((ms, total))
    if total < 0:
        progress = [(ms, -value) for ms, value in progress]
    return progress


def interpolate(track, x):
    if x <= track[0][0]:
        return track[0][1]
    for (x0, y0), (x1, y1) in zip(track, track[1:]):
        if x0 <= x <= x1:
            return y0 if x1 == x0 else y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return track[-1][1]


def circular_gap(a, b):
    return abs((a - b + 180) % 360 - 180)


def rotation_result(samples, start, stop, turns=1, headings=None):
    """Fit RSRP against heading for one slow in-place rotation.

    samples: dicts with wall time "t" (seconds) and "metric" (mean antenna RSRP in dB).
    headings: optional phone readings [(ms since start, degrees)].
    """
    rows = [s for s in samples if start <= s.get("t", -1) <= stop and s.get("metric") is not None]
    if stop - start < 8 or len(rows) < 8:
        return dict(ok=False, advice="采样不足：请用 20~30 秒慢慢转完一圈再结束")
    track = unwrap_headings(headings or [])
    source, coverage = "time", 360.0 * turns
    if len(track) >= 8 and track[-1][1] >= 300:
        source, coverage = "phone", track[-1][1]
        degrees = [interpolate(track, (s["t"] - start) * 1000) for s in rows]
    else:
        degrees = [360.0 * turns * (s["t"] - start) / (stop - start) for s in rows]
    if coverage < 300:
        return dict(ok=False, advice="转动角度不足一圈，请重新慢慢转满一圈")
    points = [(math.radians(d), s["metric"]) for d, s in zip(degrees, rows)]
    fit = fit_harmonic(points)
    if fit is None:
        return dict(ok=False, advice="数据无法拟合，请重新扫描")
    consistent = None
    if coverage >= 600:
        first = fit_harmonic([p for p, d in zip(points, degrees) if d < 360])
        second = fit_harmonic([p for p, d in zip(points, degrees) if d >= 360])
        if first and second:
            consistent = circular_gap(first["phi"], second["phi"]) <= 45
    significant = fit["amplitude"] >= max(1.5, fit["sigma"]) and consistent is not False
    best = round(fit["phi"]) % 360
    if significant:
        advice = f"最佳朝向：从起始位置沿你转动的方向转约 {best}°，信号约比平均高 {fit['amplitude']:.1f} dB"
    elif consistent is False:
        advice = "两圈结果不一致，朝向影响不稳定，换位置比转方向更有效"
    else:
        advice = "朝向影响不大（小于波动），换位置比转方向更有效"
    return dict(ok=True, best_deg=best, amplitude_db=round(fit["amplitude"], 1), sigma_db=round(fit["sigma"], 1),
                samples=fit["n"], source=source, coverage_deg=round(coverage), consistent=consistent,
                significant=significant, advice=advice)


def spot_summary(samples, end, seconds=10):
    """Median of the last seconds of samples at one spot; needs at least 5 scored samples."""
    rows = [s for s in samples if end - seconds <= s.get("t", -1) <= end and s.get("score") is not None]
    if len(rows) < 5:
        return None
    scores = [s["score"] for s in rows]

    def median(name):
        values = [s[name] for s in rows if s.get(name) is not None]
        return round(statistics.median(values), 1) if values else None

    return dict(score=round(statistics.median(scores), 1), sigma=round(statistics.pstdev(scores), 1),
                rsrp=median("rsrp"), sinr=median("sinr"), metric=median("metric"), n=len(rows))


def compare_spot(spot, history):
    """Compare a new spot with the best one so far and say where to go next."""
    if not history:
        return dict(verdict="first", delta=0.0, streak=0, advice="已记录起点。换一个位置静置 10 秒后再记录对比")
    best = max(history, key=lambda h: h["score"])
    threshold = max(2.0, 2 * max(spot["sigma"], best["sigma"]))
    delta = round(spot["score"] - best["score"], 1)
    verdict = "better" if delta >= threshold else "worse" if delta <= -threshold else "same"
    streak = 0
    if verdict != "better":
        streak = 1
        for previous in reversed(history):
            if previous.get("verdict") == "better" or previous.get("verdict") == "first":
                break
            streak += 1
    if verdict == "better":
        advice = f"比之前最好的位置高 {delta:.1f} 分，可以沿这个方向继续尝试"
    elif streak >= 3:
        advice = f"连续 {streak} 个位置没有改善，建议回到最佳位置「{best['label']}」"
    elif verdict == "same":
        advice = "与最佳位置的差别在波动范围内，可以试试更大幅度的移动（靠窗、抬高）"
    else:
        advice = f"比最佳位置「{best['label']}」低 {-delta:.1f} 分，退回并换个方向"
    return dict(verdict=verdict, delta=delta, streak=streak, threshold=round(threshold, 1),
                best=best["label"], advice=advice)
