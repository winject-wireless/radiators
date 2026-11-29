# Yagi input impedance vs mesh: findings (2026-11-29)

Status: **stopped, not concluded.** No converged impedance was found for the round-rod Yagi.
Everything below is measured on the remote native-openEMS runner (16 CPUs), all runs converged
(-40 dB energy criterion), raised no solver warning, and passed the power-balance check
(`scripts/validate_results.py`, branch `feature/validation-ci-runner`). Raw summaries:
`results/*.json`. Config: `antennas/yagi_16rod_bonded_boom_measured_loop_best_p24_f24_b36_y14_fine_2450.json`
with the convergence ladder's solver settings and the 0.5 mm feed refinement; only
`mesh.max_cell_mm` (and where stated, the geometry) changes between runs.

## 1. Z at 2.45 GHz vs the global cell limit (round 4 mm-radius rods)

| max_cell_mm | cells | rod cut (x offsets across a rod) | Z (ohm) | Dmax (dBi) |
|---|---|---|---|---|
| 3.5  | 3.83 M | -4 -2 0 **1.739** 4 | 236.11 + j16.56 | 12.059 |
| 3.0  | 4.24 M | -4 -2 0 **1.739** 4 | 233.32 + j16.56 | 12.034 |
| 2.75 | 4.68 M | -4 -2 0 **1.739** 4 | 232.31 + j16.45 | 12.017 |
| 2.5  | 5.48 M | -4 -2 0 **2** 4     | 284.24 + j40.21 | 12.576 |
| 2.0  | 7.61 M | -4 -2 0 **2** 4     | 288.47 + j46.65 | 12.631 |
| 1.75 | 10.66 M | -4 -2.667 -1.333 0 **1.215 2.608** 4 | 255.38 + j21.45 | 12.244 |
| 1.5  | 13.77 M | -4 -2.667 -1.333 0 1.333 2.667 4 | 226.35 + j15.21 | 11.979 |

R spans 226-288 ohm, X 15-47 ohm, Dmax 11.98-12.63 dBi. It is not monotonic and not
converging; 1.25 mm would exceed the server's 20 M cell cap. The 3.0 and 2.5 mm rows reproduce
the historical 233.5 + j16.5 (PR #78) and Codex's 284.17 + j40.25.

## 2. What the rod cut does (partial control)

`remote_cases.py` adds a PEC cylinder of radius 2 inside every rod. It adds no metal (openEMS
reports it "unused") but seeds x lines at centre +-2, so the 3 mm grid cuts the rods
symmetrically: **279.29 + j35.83 ohm**, i.e. about 90 % of the R step and 80 % of the X step
from 233.3 -> 284.2. It is not an exact control: ~100 x lines move through smoothing (largest
0.261 mm, the rod plane itself), plus 2 extra z lines. Codex's exact A/B (change only the 16
rod planes) needs `drive.py --lines`, which the remote runner cannot take; it was only started
on the reduced geometry, below.

**But symmetry is not sufficient:** 1.5 mm cuts the rods symmetrically and reads 226 ohm.

## 3. Square-rod probe (a different antenna, used only as a numerical probe)

Every round rod replaced by an 8 x 8 mm box on grid lines (boom, loop, port unchanged):

| max_cell_mm | cells | Z (ohm) | Dmax (dBi) |
|---|---|---|---|
| 3.5 | 3.19 M | 304.68 +  j99.69 | 12.974 |
| 3.0 | 3.93 M | 305.66 + j107.39 | 13.052 |
| 2.5 | 5.32 M | 305.46 + j115.94 | 13.139 |
| 2.0 | 7.61 M | 302.18 + j126.27 | 13.219 |

R is flat within 1 % (302-306) and nothing jumps; X and Dmax drift smoothly (+26.6 ohm,
+0.25 dB over 3.5 -> 2.0 mm). So the erratic jumps of section 1 vanish when the rods are
grid-aligned.

## What this supports, and what it does not

- Supported by measurement: the round-rod Yagi's R, X and Dmax depend on the global cell limit
  by more than +-10 % and do not converge by 1.5 mm; the dependence is non-monotonic;
  grid-aligned square rods remove the non-monotonic part.
- Inference, not proven: the cause is the staircased round cross-section of the 16 rods (its
  effective size changes with how the grid cuts it). Not tested: fixed rod refinement, or a
  grid-line-exact A/B on the full model.
- Unexplained: the smooth X/Dmax drift of the square-rod probe (not tied to the rods;
  loop, feed or boom not isolated).
- Unexplained: the reduced one-director model (`reduced.py`, 1.3 M cells) radiates only 5-10 %
  of the accepted power and shows Dmax 19-22 dBi, so it fails validation. Its impedances
  (193 + j189 at 3 mm, 188 + j178 at 2.5 mm, seeded 3 mm 188 + j179) must not be used.
- `docs/feed-modelling-and-convergence.md` says the Yagi's R and X are "accurate to roughly 10 %".
  These runs say +-12 % on R and far more on X; that sentence is optimistic. Not edited here.
- Not known: which value is the true impedance of the real antenna.

## Suggested next test (not run)

Add refinement regions around every rod at a fixed resolution (as the feed has), so the rod
discretization no longer depends on the global limit, then repeat the 3.5 -> 1.5 mm sweep. If
Z stops moving, the rods are the cause and the fix is a mesh rule (and a ladder step), not a
solver change.

## Reproduce

```
python3 make_configs.py                 # g3.json, g2.5.json (and wide-band w*.json)
python3 remote_cases.py <dir>           # <dir>/remote/{r3,r3_sym,r25}.json
export RADIATORS_RUNNER_URL=...  RADIATORS_RUNNER_TOKEN=...   # never commit the token
python3 remote.py --out <res> <dir>/remote/*.json
python3 zin.py <res>/run_*; python3 summarize.py <res> results/<name>.json
```
Sweep and square-rod configs were made by editing `mesh.max_cell_mm` (and `max_cells` 20e6) on
r3.json, and by replacing each `director-*`/`reflector-*` cylinder with the box
[x-r, y-r, z0]..[x+r, y+r, z1]; those two small edits are not scripted yet.
