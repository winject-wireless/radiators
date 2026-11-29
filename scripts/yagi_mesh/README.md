# Yagi impedance vs global mesh limit

**Resolved: see `FINDINGS.md`** (rod discretization; converged ~295 + j129 ohm). The text below is the
original investigation notes.

Question: the 15-director Yagi at feed 0.5 mm gives Z = 233.2 + j16.5 ohm with a 3 mm
global cell limit and 284.2 + j40.3 ohm with 2.5 mm, though the grid lines within 2 mm of
the feed are identical. What in the surrounding mesh moves it?

Finding so far (grids only, no result yet): Y and Z lines are the same wherever there is
metal. X (the boom axis) is not: at every rod the 3 mm grid cuts the 8 mm rod at
[-4, -2, 0, 1.739, 4], the 2.5 mm grid at [-4, -2, 0, 2, 4].

    python3 make_configs.py                      # g*.json, w*.json
    source /opt/openEMS/env.sh
    python3 drive.py g3.json m3   --dump-only    # mesh lines -> m3/lines.json
    python3 drive.py g2.5.json m2.5 --dump-only
    python3 splice.py                            # ov_x_{rodcols,loop,gaps,outside}.json
    ./queue.sh W3:w3.json W3_x25:w3.json:ov_x25.json W25:w2.5.json
    python3 zin.py run_W3 run_W3_x25 run_W25

drive.py runs simulate_v2 but replaces chosen axes' lines after setup_mesh (--lines).
queue.sh pins to cores 4-7 and 3 GB; edit it for another machine. A w* run is ~1.5 h
on the 8-core Orange Pi (4 M cells, ~15 timesteps/s).
