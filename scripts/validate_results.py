#!/usr/bin/env python3
"""Judge finished simulation folders: is each result a physically valid solution?

This is the viewer-free half of CI. It reads results/<case>/result.json and
the pattern files next to it, whichever engine wrote them:

  * antennas/simulate_v2.py   (native openEMS + Python bindings, Docker)
  * site/csxcad/tools/run_wasm.mjs   (openEMS compiled to WebAssembly, node)

and applies the checks the editor and the viewer show as warnings, as failures:
the run reached its energy criterion, openEMS and the feed audit raised no
warning, S11 and impedance are finite, every far-field grid is valid, and the
accepted/radiated power balance holds. It knows nothing about plotting.

  python3 scripts/validate_results.py results                  # every case folder
  python3 scripts/validate_results.py results/yagi results/loop
  python3 scripts/validate_results.py results --report validation.json --summary summary.md

Exit status: 0 = every case valid, 1 = a case failed a check, 2 = nothing to check.
"""
import argparse
import json
import math
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "site"))
from result_quality import radiation_valid  # noqa: E402


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def finding(check, message, level="error"):
    return {"level": level, "check": check, "message": message}


def read_json(path):
    try:
        return json.loads(Path(path).read_text()), None
    except (OSError, ValueError) as error:
        return None, f"{Path(path).name}: {error}"


def same_input(a, b):
    """Two saved configs are the same simulation if they differ only in bookkeeping."""
    a, b = dict(a), dict(b)
    a.pop("simulation", None)
    b.pop("simulation", None)
    return a == b


def tail(path, lines=3):
    try:
        text = Path(path).read_text().strip().splitlines()
    except OSError:
        return None
    return " | ".join(text[-lines:]) if text else None


def check_solver(result):
    """The run must have reached its energy criterion, not merely stopped."""
    out = []
    solver = result.get("diagnostics", {}).get("solver") or {}
    termination = solver.get("termination")
    if termination != "converged":
        out.append(finding("solver", f"energy criterion not reached (termination: {termination or 'unknown'}, "
                           f"{solver.get('executed_timesteps')} of {solver.get('max_timesteps')} timesteps)"))
    excitation, executed = solver.get("excitation_timesteps"), solver.get("executed_timesteps")
    if excitation and executed is not None and executed < excitation:
        out.append(finding("solver", f"run ended after {executed} timesteps, before the excitation ended ({excitation})"))
    for key in ("aborted", "postprocessing_incomplete", "postprocessing_pending"):
        if result.get(key):
            out.append(finding("complete", f"result is flagged {key}"))
    return out


def check_warnings(result, allowed):
    """Every warning openEMS, the feed audit or the power balance raised is a failure."""
    out = []
    for message in result.get("solver_warnings") or []:
        if any(rule.search(message) for rule in allowed):
            out.append(finding("warning", message, "note"))
        else:
            out.append(finding("warning", message))
    for port in result.get("diagnostics", {}).get("ports") or []:
        for item in port.get("messages") or []:
            if item.get("level") == "error":
                out.append(finding("port", f"port {port.get('id', '?')}: {item.get('message')}"))
    return out


def check_port_data(result):
    out = []
    s11 = result.get("s11") or {}
    freq = s11.get("frequency_hz")
    if not isinstance(freq, list) or not freq:
        return [finding("s11", "no S11 frequency grid")]
    for key in ("real", "imag", "logmag_db", "phase_deg"):
        values = s11.get(key)
        if not isinstance(values, list) or len(values) != len(freq):
            out.append(finding("s11", f"s11.{key} is missing or does not match the {len(freq)}-point grid"))
        elif not all(finite(v) for v in values):
            out.append(finding("s11", f"s11.{key} has non-finite samples"))
    impedance = result.get("impedance")
    if impedance is not None:
        for key in ("real_ohm", "imag_ohm"):
            values = impedance.get(key)
            if not isinstance(values, list) or len(values) != len(freq) or not all(finite(v) for v in values):
                out.append(finding("impedance", f"impedance.{key} is missing, mismatched or non-finite"))
    return out


def check_patterns(result, folder):
    out = []
    patterns = result.get("patterns")
    if not isinstance(patterns, list) or not patterns:
        return [finding("pattern", "no far-field pattern was produced")]
    for entry in patterns:
        label = f"{(entry.get('frequency_hz') or 0) / 1e9:.4g} GHz"
        record = entry.get("record")  # a wasm result not yet split into files
        name = entry.get("file")
        if record is None and name:
            if Path(name).name != name:
                out.append(finding("pattern", f"{label}: unsafe pattern file name {name!r}"))
                continue
            record, error = read_json(Path(folder) / name)
            if error:
                out.append(finding("pattern", f"{label}: {error}"))
                continue
        if record is None:
            out.append(finding("pattern", f"{label}: no pattern data"))
            continue
        if not radiation_valid(record) or record.get("radiation_valid") is False:
            out.append(finding("pattern", f"{label}: far field invalid: {record.get('radiation_warning') or 'zero or non-finite radiated power / directivity'}"))
            continue
        if entry.get("efficiency_valid") is False or record.get("efficiency_valid") is False:
            out.append(finding("power", f"{label}: radiation efficiency {record.get('radiation_efficiency')} is not physical"))
        balance = record.get("power_balance") or {}
        if entry.get("power_balance_valid") is False or balance.get("valid") is False:
            ratio = balance.get("ratio")
            out.append(finding("power", f"{label}: power balance failed (radiated/accepted = "
                               f"{'n/a' if ratio is None else f'{ratio:.3f}'}, "
                               f"limits {balance.get('lower_limit')}..{balance.get('upper_limit')})"))
        if "realized_gain_dbi" in record and record["realized_gain_dbi"] is None and balance.get("valid") is not False:
            out.append(finding("pattern", f"{label}: realized gain was requested but is not reported", "warning"))
    return out


def metrics(result, folder):
    """The headline numbers, for the report. Never used to judge."""
    s11 = result.get("s11") or {}
    freq, db = s11.get("frequency_hz") or [], s11.get("logmag_db") or []
    best = min((i for i, v in enumerate(db) if finite(v)), key=lambda i: db[i], default=None)
    patterns = result.get("patterns") or []
    first = patterns[0] if patterns else {}
    solver = result.get("diagnostics", {}).get("solver") or {}
    return {
        "cells": result.get("mesh_total_cells"),
        "engine": result.get("generator") or "simulate_v2.py (native openEMS)",
        "seconds": result.get("seconds"),
        "termination": solver.get("termination"),
        "final_energy_db": solver.get("final_energy_db"),
        "best_s11_db": db[best] if best is not None else None,
        "best_s11_hz": freq[best] if best is not None else None,
        "max_directivity_dbi": first.get("max_directivity_dbi"),
        "radiation_efficiency": first.get("radiation_efficiency"),
    }


def validate_case(folder, allowed=()):
    """Return {case, status, findings, metrics} for one results/<case> folder."""
    folder = Path(folder)
    allowed = [re.compile(rule) if isinstance(rule, str) else rule for rule in allowed]
    report = {"case": folder.name, "status": "fail", "findings": [], "metrics": {}}
    result, error = read_json(folder / "result.json")
    if error:
        report["findings"].append(finding("run", f"no usable result: {error}" +
                                          (f"; log ends: {tail(folder / 'runner.log')}" if tail(folder / "runner.log") else "")))
        return report
    if result.get("schema_version") != 2:
        report["findings"].append(finding("schema", f"schema_version {result.get('schema_version')!r}, expected 2"))
    expected, _ = read_json(folder / "case_config.json")
    if expected is not None and not same_input(expected, result.get("input_config") or {}):
        report["findings"].append(finding("stale", "result.json was produced from a different configuration than case_config.json"))
    report["findings"] += (check_solver(result) + check_warnings(result, allowed)
                           + check_port_data(result) + check_patterns(result, folder))
    report["metrics"] = metrics(result, folder)
    report["status"] = "fail" if any(f["level"] == "error" for f in report["findings"]) else "pass"
    return report


def case_folders(paths):
    found = []
    for path in map(Path, paths):
        if (path / "result.json").is_file() or (path / "case_config.json").is_file():
            found.append(path)
        elif path.is_dir():
            found += sorted(p for p in path.iterdir()
                            if p.is_dir() and ((p / "result.json").is_file() or (p / "case_config.json").is_file()))
        else:
            found.append(path)  # reported as a missing result
    return found


def markdown(reports):
    lines = ["| case | status | engine | cells | termination | best S11 | Dmax | efficiency |",
             "|---|---|---|---|---|---|---|---|"]
    def num(value, spec):
        return "-" if value is None else format(value, spec)
    for r in reports:
        m = r["metrics"]
        best = "-" if m.get("best_s11_db") is None else f"{m['best_s11_db']:.1f} dB @ {m['best_s11_hz'] / 1e9:.3f} GHz"
        lines.append(f"| {r['case']} | {'PASS' if r['status'] == 'pass' else '**FAIL**'} | {m.get('engine', '-')} | "
                     f"{num(m.get('cells'), ',d')} | {m.get('termination') or '-'} | {best} | "
                     f"{num(m.get('max_directivity_dbi'), '.2f')} dBi | "
                     f"{num(None if m.get('radiation_efficiency') is None else m['radiation_efficiency'] * 100, '.1f')} % |")
    problems = [(r["case"], f) for r in reports for f in r["findings"] if f["level"] != "note"]
    if problems:
        lines += ["", "### Findings", ""]
        lines += [f"- **{case}** `{f['check']}` ({f['level']}): {f['message']}" for case, f in problems]
    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="+", type=Path, help="results folder(s) or case folder(s)")
    parser.add_argument("--allow-warning", action="append", default=[], metavar="REGEX",
                        help="a solver warning matching this is reported as a note, not a failure")
    parser.add_argument("--report", type=Path, help="write the full report as JSON")
    parser.add_argument("--summary", type=Path, help="append a Markdown table (for $GITHUB_STEP_SUMMARY)")
    args = parser.parse_args(argv)
    folders = case_folders(args.paths)
    if not folders:
        print("No case folders to validate", file=sys.stderr)
        return 2
    reports = [validate_case(folder, args.allow_warning) for folder in folders]
    for r in reports:
        print(f"{'PASS' if r['status'] == 'pass' else 'FAIL'}  {r['case']}")
        for f in r["findings"]:
            if f["level"] != "note" or r["status"] == "fail":
                print(f"      {f['level']:7} {f['check']}: {f['message']}")
    failed = [r for r in reports if r["status"] != "pass"]
    print(f"{len(reports) - len(failed)} of {len(reports)} cases valid")
    if args.report:
        args.report.write_text(json.dumps({"valid": not failed, "cases": reports}, indent=2))
    if args.summary:
        with args.summary.open("a") as handle:
            handle.write("## openEMS validation\n\n" + markdown(reports))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
