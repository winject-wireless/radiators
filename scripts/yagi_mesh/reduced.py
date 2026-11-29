"""Reduced Yagi rod-column A/B test. Run on the openEMS host.

python3 reduced.py --out /tmp/yagi-reduced             # prepare / inspect grids
python3 reduced.py --out /tmp/yagi-reduced --run       # controlled A/B
python3 reduced.py --out /tmp/yagi-reduced --run --natural  # also natural 3/2.5

Only the interior X planes of the retained parasitic rods differ in A/B.
The original driven loop, port, bonded boom, rod lengths and spacings are
preserved; the boom is shortened and the air domain cropped. No solver
or mesh-generator changes.
"""
import argparse
import copy
import json
import math
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BASE = ROOT / "antennas/yagi_16rod_bonded_boom_measured_loop_best_p24_f24_b36_y14_fine_2450.json"
LADDER = ROOT / "tests/fixtures/convergence/yagi_racetrack_loop.json"
p = argparse.ArgumentParser(description=__doc__)
p.add_argument("--out", type=Path, required=True)
p.add_argument("--directors", type=int, choices=(1, 3), default=1)
p.add_argument("--threads", type=int, default=4)
p.add_argument("--run", action="store_true")
p.add_argument("--natural", action="store_true")
p.add_argument("--end-criteria", type=float, default=1e-4)
a = p.parse_args()
out = a.out.resolve()
out.mkdir(parents=True, exist_ok=True)
env = dict(os.environ, RADIATORS_OPENEMS_THREADS=str(a.threads))

def write(name, obj):
    path = out / name
    path.write_text(json.dumps(obj, indent=2) + "\n")
    return path

def drive(config, dest, *flags):
    cmd = [sys.executable, str(HERE / "drive.py"), str(config), str(dest), *map(str, flags)]
    subprocess.run(cmd, cwd=out, env=env, check=True)

base = json.loads(BASE.read_text())
lad = json.loads(LADDER.read_text())
keep = {f"director-{i:02d}" for i in range(16-a.directors, 16)}
base["geometry"] = [g for g in base["geometry"]
                    if not g["name"].startswith("director-") or g["name"] in keep]
first = 24 * (15-a.directors)
boom = next(g for g in base["geometry"] if g["name"] == "square-aluminum-boom-bonded")
boom["start"][0] = first - 32
base["domain"]["start"] = [first-92, -76, -92]
base["domain"]["stop"] = [468, 76, 92]
base["name"] = f"Reduced Yagi ({a.directors} director(s), reflector, bonded boom)"
base["description"] = "Controlled rod-column mesh sensitivity experiment; not an antenna optimization."
base["solver"].update(lad["common"]["solver"])
base["solver"]["end_criteria"] = a.end_criteria
base["outputs"].update(lad["common"]["outputs"])
base["outputs"]["radiation_grid"] = {"theta_step_deg": 15, "phi_step_deg": 15}
base["mesh"]["refinements"] = copy.deepcopy(lad["steps"][1]["mesh"]["refinements"])
base["excitation"]["bandwidth_hz"] = 1e9
configs = {}
for g in (3, 2.5):
    c = copy.deepcopy(base)
    c["mesh"]["max_cell_mm"] = g
    configs[g] = write(f"g{g}.json", c)
    # Natural meshes are useful even when only the controlled A/B is run.
    drive(configs[g], out / f"mesh_g{g}", "--dump-only")

def read_grid(g):
    return json.loads((out / f"mesh_g{g}/lines.json").read_text())

grids = {g: read_grid(g) for g in configs}
centers = sorted(g["start"][0] for g in base["geometry"]
                 if g["shape"] == "cylinder" and
                 (g["name"].startswith("director-") or g["name"].startswith("reflector-")))
def cells(grid):
    return math.prod(len(grid[ax])-1 for ax in "xyz")

for g, grid in grids.items():
    print(f"Natural {g} mm: {cells(grid):,} cells", flush=True)
    for center in centers:
        print(center, [round(v-center, 6) for v in grid["x"] if center-4-1e-8 <= v <= center+4+1e-8])

# Force the reported pattern even if cropping changes the natural smoothing.
# Keep the rod edge planes and every grid line outside their interiors.
# Both cases share the same base 3 mm mesh, including all Y/Z lines,
# feed lines, air gaps and PML. Use all axes explicitly for reproducibility.
overrides = {}
for label, offsets in (("asym", (-2, 0, 1.739)), ("sym", (-2, 0, 2))):
    grid = copy.deepcopy(grids[3])
    x = grid["x"]
    for center in centers:
        for edge in (center-4, center+4):
            if not any(abs(v-edge)<1e-7 for v in x):
                raise RuntimeError(f"Missing original rod edge {edge}")
        x = [v for v in x if not center-4+1e-7 < v < center+4-1e-7]
        x += [center+v for v in offsets]
    grid["x"] = sorted(x)
    assert all(b>a for a,b in zip(grid["x"],grid["x"][1:]))
    overrides[label] = write(f"ov_{label}.json", grid)
    print(f"Controlled {label}: {cells(grid):,} cells", flush=True)

ga = json.loads(overrides["asym"].read_text())
gs = json.loads(overrides["sym"].read_text())
assert ga["y"] == gs["y"] and ga["z"] == gs["z"]
assert len(ga["x"]) == len(gs["x"])
diff = [(x,y) for x,y in zip(ga["x"],gs["x"]) if x != y]
assert len(diff) == len(centers) and all(abs((y-x)-0.261)<1e-7 for x,y in diff)
print("Only changed grid planes:", diff, flush=True)
if not a.run:
    sys.exit(0)

jobs = [(label, configs[3], ["--lines", path]) for label,path in overrides.items()]
if a.natural:
    jobs.extend((f"natural{g}", config, []) for g,config in configs.items())
for label, config, flags in jobs:
    dest = out / f"run_{label}"
    drive(config, dest, *flags)
    subprocess.run([sys.executable, str(HERE / "zin.py"), str(dest)], check=True)
    # Require solver diagnostics to be checked before interpreting impedance.
    # A low energy threshold is deliberately retained by default.
subprocess.run([sys.executable, str(HERE / "zin.py"),
                *[str(out / f"run_{label}") for label,_,_ in jobs]], check=True)
