"""Search OKLCH lightness/chroma per hue to maximise the worst-case pairwise
separation (normal + protan + deutan + tritan) subject to >=3:1 contrast on
the theme's chart surfaces. Prints a palette to paste into validate_chart_palette.py."""

import itertools
import math
import random
import sys

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from validate_chart_palette import SURFACES, contrast, dist  # noqa: E402


def oklch_to_hex(lightness, chroma, hue):
    a = chroma * math.cos(math.radians(hue))
    b = chroma * math.sin(math.radians(hue))
    l_comp = lightness + 0.3963377774 * a + 0.2158037573 * b
    m_comp = lightness - 0.1055613458 * a - 0.0638541728 * b
    s_comp = lightness - 0.0894841775 * a - 1.2914855480 * b
    l_cubed, m_cubed, s_cubed = l_comp**3, m_comp**3, s_comp**3
    r = 4.0767416621 * l_cubed - 3.3077115913 * m_cubed + 0.2309699292 * s_cubed
    g = -1.2684380046 * l_cubed + 2.6097574011 * m_cubed - 0.3413193965 * s_cubed
    bb = -0.0041960863 * l_cubed - 0.7034186147 * m_cubed + 1.7076147010 * s_cubed
    out = []
    for c in (r, g, bb):
        if c < -0.001 or c > 1.001:
            return None
        c = min(max(c, 0), 1)
        c = 12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055
        out.append(round(c * 255))
    return f"#{out[0]:02x}{out[1]:02x}{out[2]:02x}"


HUES = {
    "blue": 262,
    "sky": 225,
    "green": 160,
    "amber": 70,
    "orange": 40,
    "purple": 300,
    "pink": 350,
}
KINDS = ("normal", "protan", "deutan", "tritan")


def score(cols):
    return min(dist(cols[a], cols[b], k) for a, b in itertools.combinations(cols, 2) for k in KINDS)


def search(mode, iters=40000, seed=7):
    rnd = random.Random(seed)  # noqa: S311
    light_range = (0.38, 0.66) if mode == "light" else (0.62, 0.92)

    def rand_col(h):
        for _ in range(200):
            lightness = rnd.uniform(*light_range)
            chroma = rnd.uniform(0.06, 0.20)
            hx = oklch_to_hex(lightness, chroma, h)
            if hx and min(contrast(hx, s) for s in SURFACES[mode]) >= 3.2:
                return hx
        return None

    cur = {k: rand_col(h) for k, h in HUES.items()}
    best, bs = dict(cur), score(cur)
    for _ in range(iters):
        k = rnd.choice(list(HUES))
        cand = dict(best)
        c = rand_col(HUES[k])
        if not c:
            continue
        cand[k] = c
        s = score(cand)
        if s > bs:
            best, bs = cand, s
    return best, bs


if __name__ == "__main__":
    for mode in ("light", "dark"):
        pal, s = search(mode)
        print(mode, f"worst={s:.1f}", pal)
