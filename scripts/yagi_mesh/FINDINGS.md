# Yagi input impedance vs mesh: findings (2026-11-29)

Status: **rod discretization identified and converged.** The Yagi's R, X and Dmax moved with the
global cell limit because the staircased round rod cross-sections change with the grid. With
the rods meshed at a fixed resolution independent of the global limit, the result converges:
**about 295 + j129 ohm and 13.6 dBi at 2.45 GHz** (8-10 cells across the rod radius), independent
of the global limit (2.5, 3.0, 3.5 mm). The historical 233 + j17 ohm / 12.0 dBi is not the
antenna's converged value.

Everything below is measured on the remote native-openEMS runner (16 CPUs). Each case converged
(-40 dB energy criterion unless stated), raised no solver warning, and passed the power-balance
check (`scripts/validate_results.py`, branch `feature/validation-ci-runner`). Raw summaries:
`results/*.json` (new runs in `results/full_remote_rod-refinement.json`). Base config:
`antennas/yagi_16rod_bonded_boom_measured_loop_best_p24_f24_b36_y14_fine_2450.json` with the
convergence ladder's solver settings (90 000 steps) and the 0.5 mm feed refinement.

## 1. Z at 2.45 GHz vs the global cell limit, rods on the global grid (4 mm-radius rods)

| max_cell_mm | cells | rod cut (x offsets across a rod) | Z (ohm) | Dmax (dBi) |
|---|---|---|---|---|
| 3.5  | 3.83 M | -4 -2 0 **1.739** 4 | 236.11 + j16.56 | 12.059 |
| 3.0  | 4.24 M | -4 -2 0 **1.739** 4 | 233.32 + j16.56 | 12.034 |
| 2.75 | 4.68 M | -4 -2 0 **1.739** 4 | 232.31 + j16.45 | 12.017 |
| 2.62 | 5.39 M | -4 -2 0 **1.739** 4 | 239.26 + j17.00 | 12.086 |
| 2.60 | 5.37 M | -4 -2 0 **2** 4     | 284.56 + j39.69 | 12.574 |
| 2.58 | 5.38 M | -4 -2 0 **2** 4     | 284.47 + j39.79 | 12.573 |
| 2.5  | 5.48 M | -4 -2 0 **2** 4     | 284.24 + j40.21 | 12.576 |
| 2.0  | 7.61 M | -4 -2 0 **2** 4     | 288.47 + j46.65 | 12.631 |
| 1.75 | 10.66 M | -4 -2.667 -1.333 0 1.215 2.608 4 | 255.38 + j21.45 | 12.244 |
| 1.5  | 13.77 M | -4 -2.667 -1.333 0 1.333 2.667 4 | 226.35 + j15.21 | 11.979 |

R spans 226-288 ohm, X 15-47 ohm: erratic, not converging.

**The step is the rod cut.** CSXCAD's `SmoothRange(0, 4, 2, 4, M, 1.3)` returns `[0, 1.739, 4]`
for M > 2.6 mm and `[0, 2, 4]` for M <= 2.6 mm (the 2 mm left neighbour is "below M/r" only when
M/1.3 > 2). The measured switch is between 2.60 and 2.62 mm: R moves 45 ohm for a 0.02 mm change
in the global limit, with the cell count unchanged (5.37 M vs 5.39 M). A 3 mm run with PEC
cylinders of radius 2 inside every rod (seeding x lines at centre +-2) gives 279.29 + j35.83.

## 2. Fixed rod resolution removes the global-limit dependence

One refinement box over the whole rod array (`start [-8,-8,-4] stop [404,8,4]`) at a fixed
resolution makes every rod's cut identical (verified with `drive.py --dump-only`):

| box res. | cells across radius | global 3.0 mm | global 2.5 mm |
|---|---|---|---|
| 2.0 mm | 2 | 287.59 + j42.64, 12.613 | 287.57 + j44.37, 12.628 |
| 1.5 mm (1.333 cells) | 3 | 224.70 + j15.12, 11.963 | 226.11 + j15.24, 11.969 |

R changes by 0.02 and 1.4 ohm between the two global limits (before: 51 ohm). The 2.0 mm box
reproduces the old 2.0 mm global run (288.5 + j46.7), the 1.5 mm box the old 1.5 mm global run
(226.4 + j15.2): the rod resolution, not the global limit, sets Z.

## 3. Convergence with the rod cell size

Per-rod boxes (`[x-6,-8,-4]..[x+6,8,4]` around each of the 16 rods) at 3.0 mm global; a single
big box gives the same numbers (302.3 + j72.6 / 297.9 + j118.9 at 1.0 / 0.667 mm).

| rod res. | cells across radius | cells | Z (ohm) | Dmax (dBi) | change from previous |
|---|---|---|---|---|---|
| none | - | 4.24 M | 233.32 + j16.56 | 12.034 | - |
| 1.0 mm | 4 | 7.01 M | 302.51 + j72.40 | 12.940 | - |
| 0.667 mm | 6 | 9.51 M | 298.29 + j118.22 | 13.458 | dX +45.8, dDmax +0.52 |
| 0.5 mm | 8 | 12.02 M | 294.3 + j127.9 | 13.583 | dX +9.7, dDmax +0.125 |
| 0.4 mm | 10 | 15.47 M | 295.17 + j128.67 | 13.596 | dX +0.8, dDmax +0.013 |

Each step changes the result about five times less than the previous one. Converged:
**~295 + j129 ohm, 13.6 dBi.** 0.333 mm would be 20.7 M cells, over the runner's 20 M cap.

Global limit with 0.5 mm rods: 2.5 mm 292.68 + j129.03 (13.595 dBi), 3.0 mm 294.3 + j127.9
(13.583), 3.5 mm 292.45 + j130.15 (13.607): R within 0.6 %, X within 2.2 ohm, Dmax within 0.024 dB.
Before the rod fix the same global range gave R 226-288.

Rule from this: **at least 8 cells across the rod radius** (0.5 mm for 4 mm rods) is within 1 ohm
and 0.013 dB of the 10-cell result; 6 cells (0.667 mm) is within about 10 ohm in X and 0.13 dB.

## 4. Which rods matter, and why

Refining only some rods to 0.667 mm (3.0 mm global; baseline 233.3 + j16.6, 12.03 dBi;
all rods 298.3 + j118.2, 13.46 dBi):

| refined rods | Z (ohm) | Dmax (dBi) |
|---|---|---|
| reflector only | 244.40 + j23.32 | 12.130 |
| director-15 only (next to the loop) | 247.01 + j4.42 | 11.923 |
| directors 1-14 | 301.03 + j119.40 | 13.410 |
| all directors, not the reflector | 298.10 + j107.07 | 13.402 |

The far directors carry the whole effect; the rods nearest the feed barely matter. The error
accumulates with the director count. Truncated Yagis (nearest N directors plus the reflector and
boom cut to match; the domain start kept at x = -120), Dmax error against the 0.5 mm result:

| directors | unrefined | 1.0 mm | 0.667 mm |
|---|---|---|---|
| 3 | 0.12 dB | 0.07 | 0.02 |
| 6 | 0.24 | 0.10 | 0.02 |
| 10 | 0.97 | 0.28 | 0.04 |
| 15 | 1.55 | 0.64 | 0.13 |

(Full numbers in `results/full_remote_rod-refinement.json`, group `truncated_directors`.)

Ruled out as the main driver: the PEC area the grid assigns to a rod (the effective radius from
openEMS's own `--debug-PEC` edges is within -4 % .. +2 % of 4 mm for every cell size from 2.0 to
0.4 mm, with no trend, and 2.0 and 1.333 mm cells have nearly the same radius yet Z 288 + j43 vs
225 + j15); the z resolution at the rod tips (adding it changes Z by <= 10 ohm); the boom and
loop resolution (per-rod boxes give the same Z as one box covering them).

## 5. Square-rod probe (a different antenna, used only as a numerical probe)

Every round rod replaced by an 8 x 8 mm box on grid lines: R flat within 1 % (302-306), X and
Dmax drift smoothly (+26.6 ohm, +0.25 dB over 3.5 -> 2.0 mm). Consistent with the staircase
cut being the source of the erratic jumps. (`results/full_remote_square-rod-probe.json`.)

## 6. Smaller models (a mechanism check, not the antenna)

`examples/parametric_yagi.json` (3 elements, 2 mm rods, dipole feed) converges with the same
behaviour: unrefined 29.9 + j0.1 ohm / 7.56 dBi, converged at 38.2-38.5 ohm, X -3.8 to -5.7 ohm, 6.83-6.86 dBi from
0.5 mm (4 cells across the radius) down; an outlier at 3 cells (35.8 ohm, 7.02 dBi). Two caveats found while doing it:

- The shipped example's port spans z = +-1.5 mm but the rod ends are at +-1.0 mm, so the port
  overlaps the copper by 0.5 mm on each side and all runs fail power balance (about 92 %).
  Setting the port to +-gap/2 fixes it. The repo file is not edited.
- Extending it with more directors in free space does not converge: N >= 6 hits the 90 000 step cap
  at -23 to -36 dB. Truncating the real Yagi (section 4) converges in 17-33 k steps.
- A truncated model whose domain start moves so the origin lies outside the near-field box gives
  "Far-field unavailable: zero radiated power". Keep the origin inside (this also explains the
  earlier one-director reduced model failing validation).

## What this supports, and what it does not

- Measured: with the rod discretization fixed, the full Yagi's Z and Dmax converge to
  295 + j129 ohm and 13.6 dBi and no longer depend on the global cell limit; the coarse-rod
  historical values were off by -62 ohm (R), -112 ohm (X) and -1.55 dB.
- Measured: the error from the rods grows with the number of directors.
- Not tested: the loop wire's own cross-section, the boom, the feed and the domain/PML at the
  converged rod resolution. The 0.5 mm feed refinement was used throughout.
- Not known: how the converged model compares with the real antenna (needs a measurement).
- Consequence: the loop was tuned (`..._best_p24_f24_b36_y14_...`) against the coarse-rod model;
  295 + j129 ohm is a poor 50 ohm match, so the design needs re-tuning on a converged mesh.
- `docs/feed-modelling-and-convergence.md` said the Yagi's R and X are "accurate to roughly 10 %";
  corrected there.
- Mesh rule implied: fix the rod cell size (per-object refinement) instead of relying on the
  global limit; at least 8 cells across the rod radius. Refinement boxes are axis-wide, so this is
  cheap here only because all rods share y and z.

## Reproduce

```
export RADIATORS_RUNNER_URL=https://host/openems  RADIATORS_RUNNER_TOKEN=...   # never commit the token
python3 rod_cases.py <base.json> <dir>        # pr_g*_r*.json, trunc*_r*.json, sub_*_r*.json
source /opt/openEMS/env.sh
python3 drive.py <dir>/pr_g3.0_r0.5.json <out> --dump-only    # check the rod cut and cell count first
python3 remote.py --out <res> <dir>/pr_g3.0_r0.5.json ...      # runner queues jobs, cpus per config
python3 zin.py <res>/run_*; python3 summarize.py <res> results/<name>.json
python3 <validation-branch>/scripts/validate_results.py <res>
```
`<base.json>` is the repo Yagi config with the ladder solver settings (90 000 steps,
-40 dB) and the 0.5 mm feed refinement. The runner caps a job at 20 M cells; a job can be cancelled
with `DELETE /v1/jobs/<id>`. If a run ends before the excitation (validate says so), rerun with
`solver.end_criteria` 1e-6.
