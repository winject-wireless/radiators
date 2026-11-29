"""Write w3.json / w2.5.json: the Yagi ladder's feed-0.5 mesh at a 3 mm and a 2.5 mm
global cell limit, with a 1 GHz excitation bandwidth (shorter pulse, same Z at 2.45 GHz).
g3.json / g2.5.json keep the ladder's 200 MHz bandwidth. Run from this directory."""
import json
from pathlib import Path
root = Path(__file__).resolve().parents[2]
base = json.load(open(root / "antennas/yagi_16rod_bonded_boom_measured_loop_best_p24_f24_b36_y14_fine_2450.json"))
lad = json.load(open(root / "tests/fixtures/convergence/yagi_racetrack_loop.json"))
for g in (3, 2.5):
    c = json.loads(json.dumps(base))
    c["solver"].update(lad["common"]["solver"]); c["outputs"].update(lad["common"]["outputs"])
    c["mesh"]["refinements"] = lad["steps"][1]["mesh"]["refinements"]
    c["mesh"]["max_cell_mm"] = g
    json.dump(c, open(f"g{g}.json", "w"), indent=1)
    c["excitation"]["bandwidth_hz"] = 1e9
    c["outputs"]["radiation_frequencies_hz"] = [2450000000]
    json.dump(c, open(f"w{g}.json", "w"), indent=1)
