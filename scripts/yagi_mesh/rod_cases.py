"""Rod-refinement cases for the full 15-director Yagi on the remote runner.

  python3 rod_cases.py <base.json> <outdir>

<base.json> is the Yagi config with the ladder solver settings and the 0.5 mm feed
refinement (r3.json in FINDINGS.md). Writes configs into <outdir>:

  pr_g{M}_r{res}.json   one refinement box per rod (x +-6, y +-8, z +-4 around each rod
                        centre) at `res` mm, global limit M mm. res=none -> no rod boxes.
  trunc{N}_r{res}.json  as above but only the N directors nearest the loop (plus the
                        reflector, boom cut to match). The domain start stays at x=-120:
                        the far field is computed about the origin, and a domain that
                        excludes the origin gives "Far-field unavailable".
  sub_{name}_r{res}.json  only some rods refined (reflector / director-15 / 1..14 / all
                        directors), to find which rods drive the drift.

Refinement boxes are axis-wide: they add lines across the whole domain in x, y and z, so
a box is only cheap when the refined rods share y and z (they do here: y = 0, z = 0).
Run with remote.py, then zin.py, summarize.py and validate_results.py (see README).
"""
import json, sys
from pathlib import Path

DIRECTOR_X = [24 * i for i in range(15)]      # director-01 .. director-15 along the boom
REFLECTOR_X = 396


def boxes(xs, res):
    return [{"start": [x - 6, -8, -4], "stop": [x + 6, 8, 4], "resolution_mm": res} for x in xs]


def build(base, xs_refined, res, max_cell_mm=3.0, keep_directors=None, cpus=4):
    c = json.loads(json.dumps(base))
    if keep_directors is not None:
        keep = DIRECTOR_X[-keep_directors:]
        geom = []
        for g in c["geometry"]:
            if g["name"].startswith("director-") and g["start"][0] not in keep:
                continue
            if g["name"] == "square-aluminum-boom-bonded":
                g["start"][0] = min(keep) - 32
            geom.append(g)
        c["geometry"] = geom                    # domain start deliberately unchanged
    c["mesh"]["max_cell_mm"] = max_cell_mm
    c["mesh"]["max_cells"] = 20_000_000          # the remote runner's cap
    if res:
        c["mesh"]["refinements"] = boxes(xs_refined, res) + c["mesh"]["refinements"]
    c["solver"]["resources"] = {"cpus": cpus, "memory_gib": 14}
    return c


def main(base_path, out):
    base = json.loads(Path(base_path).read_text())
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    allrods = DIRECTOR_X + [REFLECTOR_X]
    for M in (2.5, 3.0, 3.5):
        for res in (None, 2.0, 1.5, 1.0, 0.667, 0.5, 0.4):
            (out / f"pr_g{M}_r{res}.json").write_text(json.dumps(build(base, allrods, res, M), indent=1))
    for n in (3, 6, 10, 15):
        xs = DIRECTOR_X[-n:] + [REFLECTOR_X]
        for res in (None, 1.0, 0.667, 0.5):
            c = build(base, xs, res, keep_directors=n)
            (out / f"trunc{n}_r{res}.json").write_text(json.dumps(c, indent=1))
    subsets = {"reflector": [REFLECTOR_X], "dir15": [336], "dir1to14": DIRECTOR_X[:14],
               "alldirs": DIRECTOR_X}
    for name, xs in subsets.items():
        (out / f"sub_{name}_r0.667.json").write_text(json.dumps(build(base, xs, 0.667), indent=1))
    print("wrote", len(list(out.glob("*.json"))), "configs to", out)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(*sys.argv[1:])
