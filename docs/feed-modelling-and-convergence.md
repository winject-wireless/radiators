# Feed modelling and mesh convergence

A finished FDTD run is not a converged one. This note records what makes a
schema-v2 lumped feed converge, what the simulator now checks, and how to run
the convergence ladders.

## Why a PEC antenna reported 60–90% radiation efficiency

The 2.45 GHz racetrack loop and the 15-director Yagi built on it reported a
radiation efficiency that fell as the feed mesh was refined, although every
conductor is PEC and nothing in the model can dissipate power:

| racetrack loop, 4 mm PEC conductor, 3 mm global mesh | feed 1 mm | feed 0.5 mm |
|---|---|---|
| port spans the 8 mm centreline gap: radiation efficiency | 89.9% | **77.1%** |
| port spans the 8 mm centreline gap: R, X | 206.5, +3.8 Ω | 231.9, +19.6 Ω |
| port spans the 4 mm air gap: radiation efficiency | **99.82%** | **99.81%** |
| port spans the 4 mm air gap: R, X | 183.9, −32.4 Ω | 179.9, −34.6 Ω |
| max directivity (both feeds) | 2.75 dBi | 2.77 dBi |

Three separate things were wrong with the feed, in order of severity.

1. **The port box overlapped its own conductor.** A CSXCAD `wire` has capsule
   ends: its metal reaches one wire radius past the last centreline point. The
   loop's centreline ends are 8 mm apart with a 2 mm radius, so the air gap is
   4 mm, not 8 mm. The port was drawn across the full 8 mm.
   openEMS applies lumped elements *after* the metal
   (`Operator::CalcPEC()` then `Operator::Calc_LumpedElements()` in
   `openems.cpp`), so the port replaced the PEC in the overlapping cells, and
   the number of cells it replaced changed with every mesh change: 2 cells per
   side at 1 mm, 4 at 0.5 mm. The feed network itself was mesh dependent, which
   is why the impedance never settled and the accepted power was wrong.
2. **The port was electrically long.** A lumped port's voltage is the line
   integral of E over the whole port box, while its current is a single H loop
   on the port's mid-plane. That pair is only a consistent terminal pair while
   the gap is electrically short. At 8 mm (0.065 λ) the measured accepted power
   is roughly 1% off even with no metal overlap; at 4 mm (0.033 λ) it is 0.2%.
3. **The port has no transverse extent**, so its feed cross-section is one mesh
   cell. That is tolerable while the feed cells stay comparable to the
   conductor's width (the loop converges within 2.2% in R and 2.2 Ω in X), but
   it does not converge in general: a 1 mm PEC dipole wire fed by a zero-width
   port drifted from X = +11 Ω at a 1 mm feed cell to +34 Ω at 0.25 mm, purely
   because the feed strip shrank with the mesh.

## What the ladders measure

| ladder | steps | efficiency | verdict |
|---|---|---|---|
| `dipole_pec` | 6 / 4 / 3 mm | 99.97–99.99% | **CONVERGED** |
| `racetrack_loop_pec` | feed 1 / 0.5 / 0.25 mm | 99.88 / 99.77 / 99.74% | **CONVERGED** |
| `yagi_racetrack_loop` | feed 1 / 0.5 mm | 100.40 / 100.31% | **NOT CONVERGED** (R, X, realized gain) |

The Yagi is the honest limit of this feed model. Moving its port into the air
gap fixed the efficiency collapse outright — on the shipped feed it read 92.66%
at a 1 mm feed mesh and 82.93% at 0.5 mm, with X running from +47.9 to +99.0 Ω;
in the air gap it reads 100.40% and 100.31%, and the directivity it always
reported (12.013 → 12.031 dBi) is confirmed rather than changed:

| 15-director Yagi, 2.45 GHz | feed 1 mm | feed 0.5 mm |
|---|---|---|
| port spans the 8 mm centreline gap: efficiency | 92.66% | **82.93%** |
| port spans the 8 mm centreline gap: R, X | 285.9, +47.9 Ω | 284.2, +99.0 Ω |
| port spans the 8 mm centreline gap: realized gain | 8.643 dBi | 7.914 dBi |
| port spans the 4 mm air gap: efficiency | **100.40%** | **100.31%** |
| port spans the 4 mm air gap: R, X | 264.3, +8.5 Ω | 233.5, +16.5 Ω |
| port spans the 4 mm air gap: realized gain | 9.315 dBi | 9.672 dBi |
| max directivity (air-gap feed) | 12.016 dBi | 12.031 dBi |

Against the acceptance criteria the air-gap Yagi passes on directivity
(0.015 dB), S11 (0.44 dB) and efficiency (100.4 / 100.3%, i.e. within the
95–105% window, the excess above 100% being numerical), and **fails** on
R (−11.7%, limit 5%), X (+8.0 Ω, limit 5 Ω) and realized gain (+0.357 dB,
limit 0.3 dB) — the gain only because the mismatch follows R and X.

That residual is defect 3 below, not a new fault: the port has no transverse
extent, so its feed strip is one mesh cell wide and shrinks as the mesh is
refined. The loop alone absorbs this (ΔR ≤ 3.3% over a 4× range) because its
feed-point resistance is low; the Yagi's driven loop sits at 230–290 Ω, where
the same absolute drift is a larger fraction and the reactance is more
sensitive. Efficiency is unaffected because it is a ratio of two powers that
both scale with the feed strip. **A converged Yagi input impedance needs a feed
with a mesh-independent transverse width** — a short pair of flat terminals
across the gap, not a wider port box, since a box re-introduces the overlap of
defect 1 through its PEC caps. Until then, read the Yagi's efficiency from
these runs; treat its R, X and directivity as **not** accurate to roughly 10%.
The feed is not the dominant error: with the 8 mm rods left on the global grid
the Yagi's R, X and Dmax are off by about 62 ohm, 112 ohm and 1.55 dB from the
rod-converged values (about 295 + j129 ohm, 13.6 dBi at 0.4 mm rod cells),
because the staircased rod cross-sections change with the global cell limit
and the error accumulates over the 15 directors. See
`scripts/yagi_mesh/FINDINGS.md`.

Nothing was wrong with the solver, the NF2FF box or the post-processing
formulas. Specifically ruled out by measurement:

- **Angular grid**: `Prad` is openEMS's surface integral of the Poynting vector
  over the near-field box, not a sum over the requested directions. Re-running
  `nf2ff` on the same near fields at 1°, 2°, 5°, 10° and 20° steps changes
  `Prad` by 0 and only coarsens `Dmax` (−0.16 dB at 20°).
- **Energy decay**: tightening the end criterion from −40 dB to −60 dB (and
  raising the timestep limit) moved the loop's efficiency from 90.53% to
  90.69%, i.e. the truncation was never the 10% error.
- **Realized gain, efficiency and mismatch formulas**: a PEC dipole whose port
  fills its air gap reports 99.97–99.99% efficiency and 2.154 dBi directivity
  (analytic: 2.15 dBi) across a 6 → 3 mm mesh ladder.
- **The missing port resistance**: `--- Series/Parallel Lumped RLC load ---
  Active cells: 0` in every log is not a fault. A lumped element with only `R`
  is a parallel RC, which openEMS applies in `Operator::Calc_LumpedElements()`;
  the RLC *extension* that prints that line only handles series circuits.

## Rules for a lumped feed

- Put the port **inside the air gap**, clear of the metal. Remember that
  `wire` and `cylinder` radii extend the metal beyond the centreline, with
  capsule ends for a `wire` and flat caps for a `cylinder`.
- Keep the gap **electrically short**: under 0.05 λ, and as few cells as the
  geometry allows.
- Prefer a port whose transverse extent matches the conductor it feeds when
  the conductor is a flat terminal pair. For a round conductor, a zero-width
  port in the gap is usually the better of the two: a wide box adds PEC caps
  the width of the box, which again overlap a rounded conductor.
- **Put the port on the grid.** openEMS does not snap a port to the mesh: it
  takes the box as given, so a face with no thickness that lies *between* two
  lines encloses no primary edge. The excitation box is then unused, every
  energy sample is zero, and nothing else in the output looks wrong. This is
  easy to hit under `grid_mode: "uniform"`, where the grid is a plain
  `linspace` over the domain and **no line is added for geometry or for
  ports** — unlike `"feature"` mode, which adds lines at both. A zero-width
  port in a uniform grid must therefore have its flat coordinates chosen by
  hand to land on grid lines, and those lines must also fall inside the air
  gap. If the geometry's gap and the uniform step cannot both be satisfied,
  use `"feature"` mode rather than moving the port into the metal.
- **Never** read an impedance or an efficiency from a single mesh. Run the
  ladder.

## The checks the simulator now makes

`antennas/v2_validation.py` (and `site/csxcad/js/sim/port-audit.js`, for the
in-browser runs) add to `result.json`:

- `diagnostics.solver`: timestep, excitation length, executed timesteps, final
  energy in dB and the termination reason, parsed from openEMS's own output.
- `diagnostics.ports[]`: each port snapped onto the final grid — cells along
  the excitation direction, transverse cells, length in mm and in wavelengths,
  how many of its cells overlap which conductor, and the messages below.
- `diagnostics.mesh`: the real minimum and maximum cell per axis.
- `diagnostics.lossless_model`: true when no material can dissipate power.
- `patterns[].power_balance`: accepted power, radiated power, their ratio and
  whether that ratio is acceptable for this model.
- `solver_warnings[]`: everything worth seeing, including openEMS's own
  warnings. The editor shows these on the result panel.

A warning is raised when a port snaps to zero length (openEMS would silently
skip its lumped element), when a port with no extent along an axis does not sit
on a grid line of that axis (openEMS would find no cells to excite), when a
port overlaps a conductor, when a port is longer than 0.05 λ, when the run did not reach its energy criterion, and when a
lossless model radiates less than 95% or more than 102% of its accepted power.
Radiation efficiency is always reported as measured — never clamped, scaled or
forced towards 100%.

## Running a convergence ladder

A ladder names a base config and a list of mesh-only patches, so every step
simulates the same antenna:

```bash
python3 scripts/convergence.py tests/fixtures/convergence/dipole_pec.json \
    --results results/convergence --run
```

It prints the measured value per step, the change on each refinement, and
`CONVERGED` or `NOT CONVERGED` with the reason; the exit status is nonzero when
a criterion fails. Without `--run` it only judges results that already exist,
so a long ladder can be simulated elsewhere and evaluated afterwards.

Acceptance criteria, per consecutive pair of steps:

| quantity | limit |
|---|---|
| max directivity | 0.3 dB |
| max realized gain | 0.3 dB |
| S11 over the band | 0.5 dB |
| input resistance | 5% |
| input reactance | 5 Ω |
| radiation efficiency of a lossless model | 95–105%, above 100% is numerical error |
| solver | energy criterion met, no warnings |

S11 in dB is unstable through a deep null, where a converged reflection
coefficient still swings several dB. The criterion is therefore judged on the
frequencies where at least one of the two runs is above −20 dB, and the worst
case over every point is printed beside it. Override `tolerances.s11_floor_db`
in the ladder to change that.

The three committed ladders are:

- `tests/fixtures/convergence/dipole_pec.json` — PEC half-wave dipole, three
  steps, about a minute each. The reference: it must stay at 100% efficiency.
- `tests/fixtures/convergence/racetrack_loop_pec.json` — the 2.45 GHz loop,
  three steps, a few minutes each.
- `tests/fixtures/convergence/yagi_racetrack_loop.json` — the full Yagi, two
  steps at roughly 3.3 M cells and half an hour each. Not for CI, and it does
  not pass yet: see the table above.

`scripts/test_convergence.py` tests the harness and the validation logic
against measured numbers from these antennas without running openEMS, and
`node site/csxcad/check.mjs` checks that the browser path's feed audit and
power balance agree with the Python ones.
