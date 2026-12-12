"""Approximate daylight intervals in UTC, independent of viewer time zone."""
from calendar import isleap
from datetime import datetime, timezone
from math import acos, cos, degrees, radians, sin, tan, tau


def daylight_windows(start, end, latitude, longitude):
    """Intersect [start, end) with sunrise to sunset for each solar day.

    NOAA fractional-year approximation, longitude positive east:
    https://gml.noaa.gov/grad/solcalc/solareqns.PDF
    """
    lat = radians(latitude)
    windows = []
    # Solar noon can fall on the neighbouring UTC date near the date line.
    for day in range(int(start // 86400) - 1, int(end // 86400) + 2):
        midnight = day * 86400
        date = datetime.fromtimestamp(midnight, timezone.utc)
        g = tau * (date.timetuple().tm_yday - 1) / (366 if isleap(date.year) else 365)
        correction = 229.18 * (
            0.000075 + 0.001868*cos(g) - 0.032077*sin(g)
            - 0.014615*cos(2*g) - 0.040849*sin(2*g))
        decl = (0.006918 - 0.399912*cos(g) + 0.070257*sin(g)
                - 0.006758*cos(2*g) + 0.000907*sin(2*g)
                - 0.002697*cos(3*g) + 0.00148*sin(3*g))
        angle = cos(radians(90.833)) / (cos(lat)*cos(decl)) - tan(lat)*tan(decl)
        if angle >= 1:  # polar night
            continue
        noon = midnight + 60 * (720 - 4*longitude - correction)
        half_day = 240 * degrees(acos(max(-1, angle)))
        lo, hi = max(start, noon - half_day), min(end, noon + half_day)
        if lo < hi:
            if windows and lo <= windows[-1][1]:
                windows[-1] = (windows[-1][0], max(hi, windows[-1][1]))
            else:
                windows.append((lo, hi))
    return windows


def sample_windows(windows, count):
    """Spread frames over the combined daylight duration, skipping each night."""
    step = sum(hi - lo for lo, hi in windows) / count
    targets = []
    index = 0
    elapsed = 0
    for i in range(count):
        offset = (i + 0.5) * step
        lo, hi = windows[index]
        while offset >= elapsed + (hi - lo) and index + 1 < len(windows):
            elapsed += hi - lo
            index += 1
            lo, hi = windows[index]
        targets.append((lo + (offset - elapsed), lo, hi))
    return step, targets
