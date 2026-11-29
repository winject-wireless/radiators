"""Configs for the remote runner, which runs simulate_v2.py on a config and cannot take a
grid override (drive.py --lines). reduced.py already wrote g3.json / g2.5.json into <dir>.

  python3 remote_cases.py <dir>      # writes <dir>/remote/{r3,r3_sym,r25}.json

r3      reduced Yagi, 3 mm global limit            (rods cut at -4 -2 0 1.739 4)
r3_sym  r3 plus a PEC cylinder of radius 2 inside every rod, same axis and length: the metal
        is unchanged, but its bounds seed X lines at centre +-2, so the rods are cut at
        -4 -2 0 2 4 like the 2.5 mm grid. Nothing else is meant to change; check with
        drive.py --dump-only and diff the lines.
r25     reduced Yagi, 2.5 mm global limit
"""
import copy, json, sys
from pathlib import Path
d = Path(sys.argv[1]); out = d / "remote"; out.mkdir(exist_ok=True)
g3 = json.loads((d / "g3.json").read_text()); g25 = json.loads((d / "g2.5.json").read_text())
sym = copy.deepcopy(g3)
helpers = []
for g in g3["geometry"]:
    if g["shape"] == "cylinder" and g["name"].startswith(("director-", "reflector-")):
        h = copy.deepcopy(g)
        h["name"] = "mesh-seed-" + g["name"]
        h["radius"] = g["radius"] / 2
        helpers.append(h)
sym["geometry"] += helpers
sym["name"] = g3["name"] + " + rod mesh seeds"
for name, cfg in (("r3", g3), ("r3_sym", sym), ("r25", g25)):
    cfg = copy.deepcopy(cfg)
    cfg["solver"].setdefault("resources", {})["cpus"] = 5
    (out / f"{name}.json").write_text(json.dumps(cfg, indent=2) + "\n")
print("wrote", sorted(p.name for p in out.glob("*.json")), f"({len(helpers)} seed cylinders)")
