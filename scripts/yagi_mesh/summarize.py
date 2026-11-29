"""summarize.py <res dir> <out.json>: one line of headline numbers per run_* folder (no big arrays)."""
import json, sys
from pathlib import Path
rows = {}
for d in sorted(Path(sys.argv[1]).glob("run_*")):
    r = json.loads((d / "result.json").read_text())
    f = r["impedance"]["frequency_hz"]; i = min(range(len(f)), key=lambda k: abs(f[k] - 2.45e9))
    p = r["patterns"][0]; rec = p.get("record", {}); s = r["diagnostics"]["solver"]
    rows[d.name[4:]] = {"z_ohm": [round(r["impedance"]["real_ohm"][i], 3), round(r["impedance"]["imag_ohm"][i], 3)],
        "cells": r["mesh_total_cells"], "mesh_cells": r["mesh_cells"], "dmax_dbi": round(p["max_directivity_dbi"], 3),
        "efficiency": round(p["radiation_efficiency"], 4), "timesteps": s["executed_timesteps"],
        "final_energy_db": s["final_energy_db"], "termination": s["termination"],
        "solver_warnings": r.get("solver_warnings", []), "max_cell_mm": r["input_config"]["mesh"]["max_cell_mm"]}
Path(sys.argv[2]).write_text(json.dumps(rows, indent=2) + "\n")
print(json.dumps({k: v["z_ohm"] for k, v in rows.items()}))
