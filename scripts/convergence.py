#!/usr/bin/env python3
"""Mesh-convergence regression harness for schema-v2 antennas.

A ladder file names a base antenna config and a list of refinement steps. Each
step is a deep patch of that config, so the geometry, ports, excitation and
solver settings stay identical and only the mesh changes. The harness runs the
steps it is missing, then compares consecutive steps against the acceptance
criteria: a result is converged only when refining the mesh again no longer
moves the answer, and a lossless model must radiate what it accepts.

    python3 scripts/convergence.py tests/fixtures/convergence/dipole_pec.json \
        --results results/convergence --run

Without --run it only evaluates results already present, so a long FDTD ladder
can be run elsewhere (or in parallel) and judged afterwards.
"""
import argparse
import copy
import json
import math
from pathlib import Path
import subprocess
import sys

REPO = Path(__file__).resolve().parent.parent

# The acceptance criteria. A ladder may tighten or loosen them per antenna.
TOLERANCES = {
    "directivity_db": 0.3,
    "realized_gain_db": 0.3,
    "s11_db": 0.5,
    "resistance_percent": 5.0,
    "reactance_ohm": 5.0,
    "efficiency_min": 0.95,
    "efficiency_max": 1.05,
    # |S11| in dB swings wildly through a deep null, where a tiny change in a
    # converged reflection coefficient is a large change in dB. Judge the dB
    # criterion only where at least one of the two runs is above this floor,
    # and report the unfiltered figure alongside it.
    "s11_floor_db": -20.0,
}


def deep_patch(base, patch):
    """Merge `patch` into a copy of `base`; a list or scalar replaces outright."""
    if not isinstance(patch, dict) or not isinstance(base, dict):
        return copy.deepcopy(patch)
    out = copy.deepcopy(base)
    for key, value in patch.items():
        if value is None:
            out.pop(key, None)
        else:
            out[key] = deep_patch(out.get(key), value) if isinstance(value, dict) else copy.deepcopy(value)
    return out


def load_ladder(path):
    """Resolve a ladder file into (name, tolerances, band, [(step, config)])."""
    ladder = json.loads(Path(path).read_text())
    name = ladder.get("name") or Path(path).stem
    if not isinstance(name, str) or not name.replace("-", "").replace("_", "").isalnum():
        raise ValueError("Ladder name must be alphanumeric with - or _")
    if "config" in ladder:
        base = ladder["config"]
    else:
        base_path = Path(ladder["base"])
        base = json.loads((base_path if base_path.is_absolute() else REPO / base_path).read_text())
    steps = ladder.get("steps") or []
    if len(steps) < 2:
        raise ValueError("A convergence ladder needs at least two steps")
    tolerances = {**TOLERANCES, **ladder.get("tolerances", {})}
    unknown = set(ladder.get("tolerances", {})) - set(TOLERANCES)
    if unknown:
        raise ValueError(f"Unknown tolerances: {sorted(unknown)}")
    base = deep_patch(base, ladder.get("common", {}))
    cases = []
    labels = set()
    for index, step in enumerate(steps):
        label = step.get("name") or f"step{index + 1}"
        if label in labels:
            raise ValueError(f"Duplicate step name {label!r}")
        labels.add(label)
        config = deep_patch(base, {k: v for k, v in step.items() if k != "name"})
        config["name"] = f"{base.get('name', name)} [{label}]"
        cases.append((label, config))
    return name, tolerances, ladder.get("evaluate_hz"), cases


def run_case(config, outdir, simulate=None):
    """Run one ladder step with simulate_v2, writing its exact input beside it."""
    outdir.mkdir(parents=True, exist_ok=True)
    config_path = (outdir / "case_config.json").resolve()
    config_path.write_text(json.dumps(config, indent=1))
    # simulate_v2 runs with cwd=antennas (it resolves the geometry scripts from
    # there), so its arguments have to be absolute: a relative --results would
    # otherwise be read against antennas/ and not exist.
    command = (simulate or [sys.executable, str(REPO / "antennas" / "simulate_v2.py")]) + \
        [str(config_path), "--output", str(outdir.resolve())]
    with (outdir / "run.log").open("w") as log:
        completed = subprocess.run(command, stdout=log, stderr=subprocess.STDOUT,
                                   cwd=str(REPO / "antennas"))
    if completed.returncode != 0:
        raise RuntimeError(f"{outdir.name}: simulate_v2 exited {completed.returncode}; see {outdir / 'run.log'}")


def stored_config(outdir):
    """The config a finished step was produced from, or None if unrecorded.

    A ladder step is identified by its config, not by its name: raising the
    timestep budget or moving a refinement makes the result on disk answer a
    different question, so reusing it would print a verdict for a ladder that
    was never run. Results simulated elsewhere have no case_config.json to
    check against, and are taken at face value.
    """
    path = outdir / "case_config.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError:
        return None


def nearest(values, target):
    return min(range(len(values)), key=lambda i: abs(values[i] - target))


def read_case(outdir, evaluate_hz):
    """Pull the comparable numbers out of one finished step."""
    result = json.loads((outdir / "result.json").read_text())
    frequencies = result["s11"]["frequency_hz"]
    config = result.get("input_config", {})
    target = evaluate_hz or config.get("excitation", {}).get("center_hz") or frequencies[0]
    index = nearest(frequencies, float(target))
    pattern = min(result.get("patterns", []),
                  key=lambda p: abs(p.get("frequency_hz", 0) - float(target)), default=None)
    if pattern is None:
        raise ValueError(f"{outdir.name}: no far-field pattern in the result")
    impedance = result.get("impedance") or {}
    record = {}
    if pattern.get("file") and (outdir / pattern["file"]).is_file():
        record = json.loads((outdir / pattern["file"]).read_text())
    return {
        "name": outdir.name,
        "frequency_hz": frequencies[index],
        "pattern_frequency_hz": pattern.get("frequency_hz"),
        "cells": result.get("mesh_total_cells"),
        "mesh_cells": result.get("mesh_cells"),
        "min_cell_mm": min((axis.get("min_mm") for axis in result.get("diagnostics", {}).get("mesh", [])
                            if axis.get("min_mm") is not None), default=None),
        "s11_frequency_hz": frequencies,
        "s11_db": result["s11"]["logmag_db"],
        "s11_at_db": result["s11"]["logmag_db"][index],
        "resistance_ohm": (impedance.get("real_ohm") or [None] * len(frequencies))[index],
        "reactance_ohm": (impedance.get("imag_ohm") or [None] * len(frequencies))[index],
        "directivity_dbi": pattern.get("max_directivity_dbi"),
        "realized_gain_dbi": pattern.get("max_realized_gain_dbi"),
        "efficiency": pattern.get("radiation_efficiency"),
        "efficiency_valid": pattern.get("efficiency_valid"),
        "mismatch_efficiency": record.get("mismatch_efficiency"),
        "power_balance": record.get("power_balance") or {},
        "lossless_model": result.get("diagnostics", {}).get("lossless_model"),
        "solver": result.get("diagnostics", {}).get("solver", {}),
        "ports": result.get("diagnostics", {}).get("ports", []),
        "solver_warnings": result.get("solver_warnings", []),
    }


def band_delta(a, b, floor_db):
    """Largest |S11| difference over the shared frequency points, in dB.

    Returns (delta over every shared point, delta over the points where either
    run is above `floor_db`, frequency of the second one).
    """
    shared = {}
    for frequency, value in zip(a["s11_frequency_hz"], a["s11_db"]):
        shared[round(float(frequency), 3)] = [value, None]
    for frequency, value in zip(b["s11_frequency_hz"], b["s11_db"]):
        key = round(float(frequency), 3)
        if key in shared:
            shared[key][1] = value
    everywhere, above, at = 0.0, 0.0, None
    for frequency, (first, second) in sorted(shared.items()):
        if first is None or second is None or not (math.isfinite(first) and math.isfinite(second)):
            continue
        delta = abs(first - second)
        everywhere = max(everywhere, delta)
        if max(first, second) >= floor_db and delta > above:
            above, at = delta, frequency
    return everywhere, above, at


def compare(previous, current, tolerances):
    """One row of the ladder: how far the answer moved on this refinement."""
    def difference(key):
        first, second = previous.get(key), current.get(key)
        if first is None or second is None:
            return None
        return second - first
    everywhere, above, at = band_delta(previous, current, tolerances["s11_floor_db"])
    resistance = difference("resistance_ohm")
    row = {
        "from": previous["name"], "to": current["name"],
        "directivity_db": difference("directivity_dbi"),
        "realized_gain_db": difference("realized_gain_dbi"),
        "s11_db": above,
        "s11_db_all_points": everywhere,
        "s11_worst_hz": at,
        "resistance_percent": None if resistance is None or not previous["resistance_ohm"]
        else 100.0 * resistance / abs(previous["resistance_ohm"]),
        "reactance_ohm": difference("reactance_ohm"),
    }
    failures = []
    for key, limit in (("directivity_db", tolerances["directivity_db"]),
                       ("realized_gain_db", tolerances["realized_gain_db"]),
                       ("s11_db", tolerances["s11_db"]),
                       ("resistance_percent", tolerances["resistance_percent"]),
                       ("reactance_ohm", tolerances["reactance_ohm"])):
        value = row[key]
        if value is None:
            withheld = [c["name"] for c in (previous, current)
                        if key == "realized_gain_db" and c.get("efficiency_valid") is False]
            if withheld:
                # simulate_v2 omits the realized gain when the efficiency it
                # would be built from is non-physical. Say that, rather than
                # reporting the symptom as a missing number.
                failures.append(f"{key}: withheld for {', '.join(withheld)}, whose radiation "
                                "efficiency is too far above 100% to build a gain from")
            else:
                failures.append(f"{key}: missing in one of the two runs")
        elif abs(value) > limit:
            failures.append(f"{key}: {value:+.3f} exceeds +-{limit}")
    row["failures"] = failures
    return row


def check_case(case, tolerances):
    """Per-step checks that do not need a second mesh: power and convergence."""
    failures = []
    efficiency = case["efficiency"]
    if efficiency is None:
        failures.append("radiation efficiency unavailable")
    elif case["lossless_model"] is not False and not (
            tolerances["efficiency_min"] <= efficiency <= tolerances["efficiency_max"]):
        failures.append(f"radiation efficiency {efficiency * 100:.1f}% outside "
                        f"{tolerances['efficiency_min'] * 100:.0f}..{tolerances['efficiency_max'] * 100:.0f}% "
                        "for a lossless model" + (" (above 100% is numerical error)" if efficiency > 1 else ""))
    solver = case["solver"] or {}
    if solver.get("termination") != "converged":
        failures.append(f"solver termination {solver.get('termination')!r}, not a met energy criterion")
    executed, excitation = solver.get("executed_timesteps"), solver.get("excitation_timesteps")
    if (solver.get("termination") != "converged" and executed is not None and excitation
            and executed < excitation):
        failures.append(f"run ended after {executed} of {excitation} excitation timesteps")
    for warning in case["solver_warnings"]:
        failures.append("solver warning: " + warning)
    return failures


def format_report(name, cases, rows, tolerances):
    lines = [f"Convergence ladder: {name}", ""]
    header = f"{'step':<18}{'cells':>11}{'min mm':>8}{'S11 dB':>9}{'R':>9}{'X':>9}{'D dBi':>8}{'gain':>8}{'eta %':>8}{'end dB':>8}"
    lines += [header, "-" * len(header)]
    for case in cases:
        solver = case["solver"] or {}
        lines.append(
            f"{case['name'][:18]:<18}{(case['cells'] or 0):>11,}"
            f"{(case['min_cell_mm'] if case['min_cell_mm'] is not None else float('nan')):>8.3f}"
            f"{(case['s11_at_db'] if case['s11_at_db'] is not None else float('nan')):>9.2f}"
            f"{(case['resistance_ohm'] if case['resistance_ohm'] is not None else float('nan')):>9.2f}"
            f"{(case['reactance_ohm'] if case['reactance_ohm'] is not None else float('nan')):>9.2f}"
            f"{(case['directivity_dbi'] if case['directivity_dbi'] is not None else float('nan')):>8.3f}"
            f"{(case['realized_gain_dbi'] if case['realized_gain_dbi'] is not None else float('nan')):>8.3f}"
            f"{(100 * case['efficiency'] if case['efficiency'] is not None else float('nan')):>8.2f}"
            f"{(solver.get('final_energy_db') if solver.get('final_energy_db') is not None else float('nan')):>8.1f}")
    lines += ["", "Consecutive refinements (limits: "
              f"D {tolerances['directivity_db']} dB, gain {tolerances['realized_gain_db']} dB, "
              f"S11 {tolerances['s11_db']} dB, R {tolerances['resistance_percent']}%, "
              f"X {tolerances['reactance_ohm']} ohm)", ""]
    for row in rows:
        def show(key, unit, digits=3):
            value = row[key]
            return "n/a" if value is None else f"{value:+.{digits}f}{unit}"
        worst = "" if row["s11_worst_hz"] is None else " at %.3f GHz" % (row["s11_worst_hz"] / 1e9)
        lines.append(f"  {row['from']} -> {row['to']}: "
                     f"D {show('directivity_db', ' dB')}, gain {show('realized_gain_db', ' dB')}, "
                     f"S11 {show('s11_db', ' dB', 2)}{worst} "
                     f"(worst of every point {show('s11_db_all_points', ' dB', 2)}), "
                     f"R {show('resistance_percent', ' %', 2)}, X {show('reactance_ohm', ' ohm', 2)}")
        for failure in row["failures"]:
            lines.append("    FAIL " + failure)
    return "\n".join(lines)


def evaluate(name, tolerances, evaluate_hz, cases, results, run=False, simulate=None):
    """Run what is missing, then judge the ladder.

    Returns (report, failures, measured), where `measured` carries the numbers
    behind the report so a caller can store or trend them.
    """
    loaded = []
    stale = []
    for label, config in cases:
        outdir = results / f"{name}__{label}"
        stored = stored_config(outdir)
        changed = stored is not None and stored != config
        if run and (changed or not (outdir / "result.json").is_file()):
            run_case(config, outdir, simulate)
        elif changed:
            stale.append(f"{label}: {outdir / 'case_config.json'} is not what this ladder now "
                         f"asks for, so its result.json answers a different question; "
                         f"re-run it with --run")
        if not (outdir / "result.json").is_file():
            raise FileNotFoundError(f"{outdir}: no result.json; pass --run to simulate it")
        case = read_case(outdir, evaluate_hz)
        case["name"] = label
        loaded.append(case)
    failures = list(stale)
    for case in loaded:
        for failure in check_case(case, tolerances):
            failures.append(f"{case['name']}: {failure}")
    rows = [compare(a, b, tolerances) for a, b in zip(loaded, loaded[1:])]
    for row in rows:
        for failure in row["failures"]:
            failures.append(f"{row['from']} -> {row['to']}: {failure}")
    report = format_report(name, loaded, rows, tolerances)
    if failures:
        report += "\n\nNOT CONVERGED:\n" + "\n".join("  - " + f for f in failures)
    else:
        report += "\n\nCONVERGED: every criterion met."
    reported = ("name", "frequency_hz", "cells", "min_cell_mm", "s11_at_db", "resistance_ohm",
                "reactance_ohm", "directivity_dbi", "realized_gain_dbi", "efficiency",
                "lossless_model", "solver")
    measured = {"tolerances": tolerances,
                "steps": [{key: case[key] for key in reported} for case in loaded],
                "refinements": rows}
    return report, failures, measured


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ladder", type=Path, nargs="+")
    parser.add_argument("--results", type=Path, default=Path("results/convergence"))
    parser.add_argument("--run", action="store_true", help="simulate the steps that have no result yet")
    parser.add_argument("--json", type=Path,
                        help="also write the measured numbers, deltas and verdict here")
    args = parser.parse_args()
    failed = False
    summary = {}
    for path in args.ladder:
        name, tolerances, evaluate_hz, cases = load_ladder(path)
        report, failures, measured = evaluate(name, tolerances, evaluate_hz, cases,
                                              args.results, run=args.run)
        print(report, flush=True)
        print()
        summary[name] = {
            "converged": not failures,
            "failures": failures,
            "evaluated_hz": [case["frequency_hz"] for case in measured["steps"]],
            "steps": measured["steps"],
            "refinements": measured["refinements"],
        }
        failed = failed or bool(failures)
    if args.json:
        args.json.write_text(json.dumps(summary, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
