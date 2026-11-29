"""Run simulate_v2 with optional per-axis grid overrides.
usage: drive.py config.json outdir [--lines lines.json] [--dump-only]
lines.json: {"x":[...], "y":[...], "z":[...]} (any subset) replaces those axes after setup_mesh."""
import sys, json, argparse
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "antennas"))
import simulate_v2 as S
p=argparse.ArgumentParser(); p.add_argument("config"); p.add_argument("out")
p.add_argument("--lines"); p.add_argument("--dump-only",action="store_true")
a=p.parse_args()
orig=S.setup_mesh
def patched(mesh,cfg,*rest):
    counts,cells=orig(mesh,cfg,*rest)
    if a.lines:
        over=json.load(open(a.lines))
        for ax,v in over.items():
            mesh.SetLines(ax,v)
    lines={ax:list(map(float,mesh.GetLines(ax))) for ax in "xyz"}
    Path(a.out).mkdir(parents=True,exist_ok=True)
    json.dump(lines,open(Path(a.out)/"lines.json","w"))
    counts=[len(lines[ax])-1 for ax in "xyz"]
    import math; cells=math.prod(counts)
    print("MESH",counts,cells,flush=True)
    if a.dump_only: sys.exit(0)
    return counts,cells
S.setup_mesh=patched
S.output_data(json.load(open(a.config)),Path(a.out).resolve())
