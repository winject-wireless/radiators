# Yagi input impedance vs mesh: final report

Date: 2026-11-29. Branch `test/yagi-mesh-sensitivity`. Working notes and raw tables:
`scripts/yagi_mesh/FINDINGS.md`; data: `scripts/yagi_mesh/results/`.

## 1. Summary

The 2.45 GHz 15-director Yagi's input impedance and gain moved with the global mesh cell limit
(R 226-288 ohm, X 15-47 ohm, Dmax 11.98-12.63 dBi over 3.5 -> 1.5 mm) and did not converge.
The cause is the staircased round rod cross-sections: the grid line that cuts each 4 mm-radius
rod changes with the global limit, and the error accumulates over the 15 directors.

With the rods meshed at a fixed resolution that does not depend on the global limit, the result
converges and the global limit stops mattering:

| | R (ohm) | X (ohm) | Dmax (dBi) |
|---|---|---|---|
| Historical (rods on the 3 mm global grid) | 233.3 | +16.6 | 12.03 |
| **Converged (rod cells 0.4-0.5 mm, 8-10 across the radius)** | **~295** | **~+129** | **~13.6** |
| Error of the historical value | -62 | -112 | -1.55 dB |

**Bottom line:** the finer the rod mesh, the more converged the result, provided the rod
resolution is fixed independently of the global limit. At least 8 cells across the rod radius is
within 1 ohm and 0.013 dB of the 10-cell value. The historical 233 + j17 ohm was not the
antenna's impedance.

## 2. Mechanism

CSXCAD's `SmoothMeshLines` inserts coordinates in oversized intervals. For a rod, the interval
from the centre to the edge (4 mm) next to a 2 mm cell is subdivided by `SmoothRange`: with
growth ratio r = 1.3 and global limit M, the left neighbour 2 mm is below M/r only when M > 2.6 mm.
Then the interval becomes a taper with first cell 4/(1 + 1.3) = 1.739 mm; otherwise it is two
uniform 2 mm cells. Reproduced with the installed CSXCAD (`SmoothRange(0, 4, 2, 4, M, 1.3)`,
blob `7398962e`): `[0, 1.739, 4]` for M = 2.75, 3.0, 3.5 and `[0, 2, 4]` for M = 2.5, 2.0.

Measured switch: between 2.60 mm (284.56 + j39.69 ohm) and 2.62 mm (239.26 + j17.00 ohm) with the
cell count unchanged (5.37 M vs 5.39 M). A 0.02 mm change of the global limit moves R by 45 ohm.

The rod cut is not the whole story: at 1.5 mm the cut is symmetric yet Z is 226 ohm. Z depends on
the rod cell size, and for a coarse rod mesh it also depends on the global limit through the cut.

## 3. Method

- Remote native-openEMS runner (16 CPUs, 20 M cell cap, jobs queued by CPU count).
- Base: `antennas/yagi_16rod_bonded_boom_measured_loop_best_p24_f24_b36_y14_fine_2450.json` with the
  convergence ladder's solver settings (90 000 steps, -40 dB) and the 0.5 mm feed refinement.
  Only the mesh settings and, where stated, the geometry changed between runs.
- Every case: converged, no solver warning, passed `scripts/validate_results.py` (power balance).
  Three cases that stopped just before the excitation ended were rerun at a -60 dB criterion.
- Refinement is by axis-wide boxes (the existing `mesh.refinements`), one around each rod
  (x +-6, y +-8, z +-4 mm), so only the rod cross-section is refined.
- The rod cut was checked before running (`drive.py --dump-only`).

## 4. Results

### 4.1 Rod resolution (per-rod boxes, global 3.0 mm)

| rod res. | cells across radius | cells | Z (ohm) | Dmax (dBi) | change from previous |
|---|---|---|---|---|---|
| none | - | 4.24 M | 233.32 + j16.56 | 12.034 | - |
| 1.0 mm | 4 | 7.01 M | 302.51 + j72.40 | 12.940 | - |
| 0.667 mm | 6 | 9.51 M | 298.29 + j118.22 | 13.458 | dX +45.8, dDmax +0.52 |
| 0.5 mm | 8 | 12.02 M | 294.3 + j127.9 | 13.583 | dX +9.7, dDmax +0.125 |
| 0.4 mm | 10 | 15.47 M | 295.17 + j128.67 | 13.596 | dX +0.8, dDmax +0.013 |

Each step changes the result about five times less than the one before. 0.333 mm (20.7 M cells)
exceeds the runner's 20 M cell cap.

### 4.2 Independence from the global limit (rods 0.5 mm)

| global limit | Z (ohm) | Dmax (dBi) |
|---|---|---|
| 2.5 mm | 292.68 + j129.03 | 13.595 |
| 3.0 mm | 294.3 + j127.9 | 13.583 |
| 3.5 mm | 292.45 + j130.15 | 13.607 |

R varies by 0.6 %, X by 2.2 ohm, Dmax by 0.024 dB. With the rods fixed at 2.0 mm the 3.0 and 2.5 mm
global limits differ by 0.02 ohm in R (287.59 vs 287.57); on the global grid they differed by 51 ohm.

### 4.3 Which rods matter

Refining only some rods to 0.667 mm (3.0 mm global; unrefined 233.3 + j16.6 / 12.03 dBi;
all rods 298.3 + j118.2 / 13.46 dBi):

| refined rods | Z (ohm) | Dmax (dBi) |
|---|---|---|
| reflector only | 244.40 + j23.32 | 12.130 |
| director-15 only (next to the loop) | 247.01 + j4.42 | 11.923 |
| directors 1-14 | 301.03 + j119.40 | 13.410 |
| all directors, not the reflector | 298.10 + j107.07 | 13.402 |

The far directors carry the whole effect. The error accumulates with the number of directors
(Yagis truncated to the nearest N directors, Dmax error against the 0.5 mm result):

| directors | unrefined | 1.0 mm | 0.667 mm |
|---|---|---|---|
| 3 | 0.12 dB | 0.07 | 0.02 |
| 6 | 0.24 | 0.10 | 0.02 |
| 10 | 0.97 | 0.28 | 0.04 |
| 15 | 1.55 | 0.64 | 0.13 |

### 4.4 Ruled out as the main cause

- **PEC area of a staircased rod:** the effective radius from openEMS's `--debug-PEC` edges is within
  -4 % .. +2 % of 4 mm for every cell size from 2.0 to 0.4 mm, with no trend. 2.0 and 1.333 mm cells
  have nearly the same radius yet Z 288 + j43 vs 225 + j15 ohm.
- **z resolution at the rod tips:** adding it changes Z by at most 10 ohm.
- **Boom and loop resolution:** per-rod boxes give the same Z as one box covering them.
- **Feed:** the 0.5 mm feed refinement was constant; the doc's feed-strip explanation does not
  account for the size of the rod effect.

### 4.5 Square rods (probe, a different antenna)

With every rod an 8 x 8 mm box on grid lines, R is flat within 1 % (302-306 ohm) and nothing jumps;
X and Dmax drift smoothly. Consistent with the round-rod staircase causing the erratic jumps.

## 5. Impact

- `docs/feed-modelling-and-convergence.md` claimed the Yagi's R and X are "accurate to roughly 10 %".
  Corrected in this change.
- The loop (`..._best_p24_f24_b36_y14_...`) was tuned against the coarse-rod model. The converged
  295 + j129 ohm is a poor 50 ohm match, so the design needs re-tuning on a converged mesh.
- Any impedance or gain from this model with rods on the global grid should be treated as
  unconverged, by an amount that grows with the number of parasitic elements.

## 6. Recommendations

1. **Per-object meshing.** Add an opt-in per-object setting on round conductors
   (`cells_across_radius`, with a `resolution_mm` override) that refines the cross-section axes only.
   Refinement lines are axis-wide, so this is cheap when objects share lines (the 16 rods share y and z)
   and costly for scattered objects; report the cell count.
2. **A check** that warns when a round conductor has fewer than 8 cells across its radius.
3. **Keep the global limit** for everything else. Existing configs stay unchanged.
4. **Re-tune the loop** on a converged mesh (rods at 8 cells across the radius).
5. **Python and browser parity:** `antennas/simulate_v2.py`, `antennas/mesh_refinement.py` and
   `site/csxcad/js/sim/mesh.js` must change together.

## 7. Limits and open items

- Not tested at the converged rod resolution: the loop wire's cross-section, the boom, the feed
  geometry and the domain/PML. The 0.5 mm feed refinement was used throughout.
- The converged model has not been compared with a measurement of the real antenna.
- Truncated and smaller models (3-element example, N-director free-space variants) are mechanism
  checks, not the antenna. Free-space director arrays with N >= 6 do not reach -40 dB within 90 000
  steps; the truncated real Yagi (boom and loop kept) does.
- Two pitfalls found: the shipped `examples/parametric_yagi.json` port overlaps the copper by 0.5 mm
  per side (fails power balance; port should be +-gap/2), and a truncated model whose domain
  excludes the coordinate origin gives an invalid far field (keep the domain start at x = -120).
  The repo's example file is not changed here.
- The earlier handoff/PDF note on native CSXCAD meshing (GUI edge detection, proposed fixed-feature
  mode) was checked: the `SmoothRange` numbers, the 1.739 mm line and the line switch reproduce.
  The GUI C++ claims were not checkable here (only the Python bindings are installed).

## 8. Reproduce

```
python3 scripts/yagi_mesh/rod_cases.py <base.json> <dir>
source /opt/openEMS/env.sh
python3 scripts/yagi_mesh/drive.py <dir>/pr_g3.0_r0.5.json <out> --dump-only   # rod cut, cell count
export RADIATORS_RUNNER_URL=...  RADIATORS_RUNNER_TOKEN=...                     # never commit the token
python3 scripts/yagi_mesh/remote.py --out <res> <dir>/pr_g3.0_r0.5.json ...
python3 scripts/yagi_mesh/zin.py <res>/run_*
python3 scripts/yagi_mesh/summarize.py <res> scripts/yagi_mesh/results/<name>.json
python3 scripts/validate_results.py <res>       # on branch feature/validation-ci-runner
```

Files: `scripts/yagi_mesh/FINDINGS.md` (tables), `rod_cases.py` (case generator),
`results/full_remote_rod-refinement.json` (all new runs, grouped by experiment).


## 9. Per-object mesh configuration

Feature grid mode supports an optional geometry-level `"mesh": {"cells_across_radius": 8}`
or `"mesh": {"resolution_mm": 0.5}` (resolution wins when both are present).
An axis-aligned cylinder or cylindrical shell receives symmetric fixed lines from
its center to its outer radius in each transverse world axis. Its longitudinal
axis is unchanged. The number of intervals on each half is rounded up; explicit
finer global/box constraints may add more lines. These are axis-wide grid planes,
not an octree. Tilted cylinders and arbitrary wire/helix/polyhedron refinement
are outside the initial implementation. Script instances pass their mesh defaults
to generated cylinders/shells unless the child specifies its own settings.
Uniform mode rejects active overrides; removing the settings or setting
`enabled: false` restores the existing mesh behavior. Use the editor's Mesh
tab to configure the object overrides and generate the mesh/cell count.
The 8-cell advisory is a starting point, not proof of convergence.


### Script-generated primitives

Each emitted primitive may specify a stable unique local `name`. Without one,
a shape-specific ordinal is assigned (for example `cylinder-1`, `cylinder-2`).
The Mesh tab shows qualified names such as `directors/cylinder-1`; Model remains
one script object. A script instance may contain both group defaults and
individual overrides keyed by local name:

```json
{
  "name": "directors",
  "script": "rod_array",
  "args": {},
  "mesh": {"cells_across_radius": 8},
  "mesh_overrides": {
    "cylinder-1": {"resolution_mm": 0.4},
    "cylinder-2": {"enabled": false}
  }
}
```

A child override replaces the emitted child's mesh setting and group default.
Resetting to Inherit restores the script-emitted setting (if any), otherwise the
group default. Entries absent from the current sweep case are retained, so
they can apply when the named primitive reappears. Explicit stable names are
recommended whenever a sweep changes generated order.


### General XYZ object bounding-box refinement

The rod-only mode is retained for existing saved configurations. New object
meshing uses the same world-space bounding box as the native/browser mesher,
including the full height of a helix and all transformed axes:

```json
"mesh": {"resolution_xyz_mm": [1, 1, 0.5]}
```

Use null for an axis that should inherit global/box constraints. A finer
overlapping constraint wins on each axis. Zero-thickness geometry refines the
cells surrounding the plane. Script defaults apply to each generated
primitive's box; child overrides remain independent. Legacy scalar and radius
fields are ignored when the XYZ vector is present. This is a rectilinear
mesh, not local 3D subgridding. Verify impedance, gain, and timestep convergence
for the new geometry rather than assuming the old rod results apply.
