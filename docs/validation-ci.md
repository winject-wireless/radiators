# Validation-only CI (no viewer)

`.github/workflows/openems-validate.yml` simulates antenna configs and judges
the results. It builds no site, no viewer and no Pages artifact, so it is the
quick gate; `openems-structured.yml` still builds and publishes the viewer.

```
config ──expand sweeps──▶ case_config.json ──engine──▶ result.json + pattern_*.json ──▶ validate_results.py
                          (scripts/sweep.py)  python | wasm                              (one set of checks)
```

## Engines

| engine | what runs | needs |
|---|---|---|
| `wasm` (default) | `site/csxcad/tools/run_wasm.mjs`: the editor's model builder and post-processing (`js/sim/model.js`, `run.js`) on the committed `site/openems/openems.wasm`, driven from node | node 24 |
| `python` | `scripts/run_simulations.py`: `antennas/simulate_v2.py` with native openEMS in the Docker image, scheduled by CPU and RAM | Docker + the `radiators-openems` image |

Both write the folder layout `results/<case>/{case_config.json, result.json,
pattern_<f>Hz.json, runner.log}`, so the validator does not know which engine ran.
On the 2.45 GHz dipole fixture they agree to 0.002 dB in S11, 0.01 Ω in Zin and
0.0001 dBi in Dmax.

## Run it

```bash
python3 scripts/validate.py --engine wasm antennas/example_monopole.json
python3 scripts/validate.py --engine python --list changed-antennas.txt
python3 scripts/validate.py --no-run --results results        # judge existing folders
python3 scripts/validate_results.py results/some_case         # same, validator only
```

Exit status is 0 when every case ran and is valid, 1 when one failed to run or
failed a check, 2 when there was nothing to do. `validation-report.json` holds
every finding and the headline numbers; in CI the same table goes to the job
summary. Earlier output in a case folder is deleted first, so a stale result
cannot pass.

## What counts as valid

A case fails unless all of these hold:

- the run reached its energy criterion (not `max_timesteps`, not aborted) and
  ran past the end of the excitation;
- openEMS, the feed audit and the power-balance check raised **no** warning
  (`--allow-warning REGEX` turns a matching one into a note);
- S11 and impedance are present, on the same grid, and finite;
- every far-field grid is valid (positive radiated power, finite directivity);
- efficiency is physical and a lossless model's radiated/accepted power ratio is
  in 0.95–1.02;
- the result's `input_config` matches `case_config.json`.

These are the checks the editor and viewer show as warnings
(`antennas/v2_validation.py`, `site/csxcad/js/sim/diagnostics.js`,
`port-audit.js`); here they fail the build. They say a result is a sound
solution of the model, not that the antenna meets a spec. For mesh convergence
use `scripts/convergence.py` ladders.

## Limits

The wasm engine is a 32-bit build, so its memory is capped at 4 GiB. On the
138 k cell dipole it ran in 1.25x the native time (11 s against 8.8 s, 8 cores,
`basic` engine). It has not been run at multi-million-cell meshes such as the
4 M cell Yagi: use `--engine python` for those (`workflow_dispatch`, or the
structured workflow on main) until that has been measured.
