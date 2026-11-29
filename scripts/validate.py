#!/usr/bin/env python3
"""Simulate antenna configs and validate the results. No viewer, no site build.

One entry point for CI, with the engine as a switch:

  --engine python   native openEMS + Python bindings in the Docker image, through
                    scripts/run_simulations.py (the same solver the published
                    results come from; needs Docker and the radiators-openems image)
  --engine wasm     openEMS compiled to WebAssembly, in node, through
                    site/csxcad/tools/run_wasm.mjs (the same model builder and
                    post-processing as the editor's Browser runner; needs only node)

Both write results/<case>/{case_config.json,result.json,pattern_*.json,runner.log},
and scripts/validate_results.py judges that folder the same way for either.

  python3 scripts/validate.py --engine wasm antennas/example_monopole.json
  python3 scripts/validate.py --engine python --list changed-antennas.txt
  python3 scripts/validate.py --no-run --results results        # validate only

Sweeps are expanded into one case per parameter set (scripts/sweep.py), exactly as
the published runner does. Exit status: 0 = every case ran and is valid, 1 = a case
failed to run or failed a check, 2 = nothing to do.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
from sweep import expand_cases  # noqa: E402
import validate_results  # noqa: E402

SAFE_PATH = re.compile(r"antennas/[A-Za-z0-9_-]+\.json")


def config_paths(args):
    names = list(args.configs)
    if args.list:
        names += [line.strip() for line in args.list.read_text().splitlines() if line.strip()]
    paths = []
    for name in dict.fromkeys(names):
        path = Path(name)
        # A list file comes from git diff output; keep the published runner's rule.
        if args.list and name not in args.configs and not SAFE_PATH.fullmatch(name):
            raise ValueError(f"Unexpected antenna path: {name!r}")
        if not path.is_file():
            raise FileNotFoundError(name)
        paths.append(path)
    return paths


def expand(paths):
    cases = []
    for path in paths:
        for case in expand_cases(json.loads(path.read_text()), path):
            cases.append((path, case))
    names = [case["output_name"] for _, case in cases]
    duplicates = {n for n in names if names.count(n) > 1}
    if duplicates:
        raise ValueError(f"Two configs produce the same case folder: {sorted(duplicates)}")
    return cases


def prepare(results, cases):
    """Write case_config.json and remove any earlier output, so a stale result cannot pass."""
    for _, case in cases:
        folder = results / case["output_name"]
        folder.mkdir(parents=True, exist_ok=True)
        for old in [*folder.glob("pattern_*.json"), folder / "result.json", folder / "runner.log"]:
            old.unlink(missing_ok=True)
        (folder / "case_config.json").write_text(json.dumps(case["config"], indent=2))


def run_wasm(results, cases, args):
    for _, case in cases:
        folder = results / case["output_name"]
        print(f"\n=== {case['output_name']} (wasm, {args.threads} threads)", flush=True)
        command = [args.node, str(ROOT / "site/csxcad/tools/run_wasm.mjs"), str(folder / "case_config.json"),
                   str(folder), "--threads", str(args.threads), "--engine", args.wasm_engine]
        # A failed run leaves no result.json; the validation below reports it, with the log tail.
        subprocess.call(command, cwd=ROOT)


def run_python(results, paths, cases, args):
    """The published runner schedules Docker jobs by CPU and RAM; hand it the configs."""
    for path in paths:
        if not SAFE_PATH.fullmatch(path.as_posix()):
            raise ValueError(f"--engine python only runs antennas/*.json configs, got {path}")
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as handle:
        handle.write("\n".join(p.as_posix() for p in paths) + "\n")
    try:
        command = [sys.executable, str(HERE / "run_simulations.py"), "--list", handle.name,
                   "--results", str(results), "--cpus-per-job", str(args.cpus_per_job),
                   "--memory-gib-per-job", str(args.memory_gib_per_job),
                   "--reserve-memory-gib", str(args.reserve_memory_gib)]
        # run_simulations keeps going after a failed job; the validation below reports it.
        subprocess.call(command, cwd=ROOT)
    finally:
        os.unlink(handle.name)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("configs", nargs="*", help="antenna config JSON files")
    parser.add_argument("--list", type=Path, help="file with one antennas/*.json path per line")
    parser.add_argument("--engine", choices=("python", "wasm"), default="wasm")
    parser.add_argument("--results", type=Path, default=Path("results"))
    parser.add_argument("--no-run", action="store_true",
                        help="do not simulate; validate the folders already in --results")
    parser.add_argument("--allow-warning", action="append", default=[], metavar="REGEX")
    parser.add_argument("--report", type=Path, default=Path("validation-report.json"))
    parser.add_argument("--summary", type=Path, default=os.environ.get("GITHUB_STEP_SUMMARY"))
    wasm = parser.add_argument_group("wasm engine")
    wasm.add_argument("--threads", type=int, default=max(1, len(os.sched_getaffinity(0))))
    wasm.add_argument("--wasm-engine", choices=("basic", "sse", "cpu"), default="basic",
                      help="openEMS FDTD engine (basic is fastest in wasm)")
    wasm.add_argument("--node", default="node")
    python = parser.add_argument_group("python engine")
    python.add_argument("--cpus-per-job", type=int, default=2)
    python.add_argument("--memory-gib-per-job", type=float, default=5)
    python.add_argument("--reserve-memory-gib", type=float, default=2)
    args = parser.parse_args(argv)

    if args.no_run:
        folders = validate_results.case_folders([args.results])
    else:
        paths = config_paths(args)
        if not paths:
            print("No antenna configurations selected: nothing to simulate")
            return 2
        cases = expand(paths)
        for path, case in cases:
            print(f"case {case['output_name']}  ({path}, {len(case['config']['geometry'])} geometry objects)")
        args.results.mkdir(parents=True, exist_ok=True)
        prepare(args.results, cases)
        if args.engine == "wasm":
            run_wasm(args.results, cases, args)
        else:
            run_python(args.results, paths, cases, args)
        folders = [args.results / case["output_name"] for _, case in cases]

    print("\n=== validation")
    reports = [validate_results.validate_case(folder, args.allow_warning) for folder in folders]
    for r in reports:
        print(f"{'PASS' if r['status'] == 'pass' else 'FAIL'}  {r['case']}")
        for f in r["findings"]:
            if f["level"] != "note" or r["status"] == "fail":
                print(f"      {f['level']:7} {f['check']}: {f['message']}")
    failed = [r for r in reports if r["status"] != "pass"]
    print(f"{len(reports) - len(failed)} of {len(reports)} cases valid")
    args.report.write_text(json.dumps({"engine": None if args.no_run else args.engine,
                                       "valid": not failed, "cases": reports}, indent=2))
    if args.summary:
        with open(args.summary, "a") as handle:
            handle.write(f"## openEMS validation ({'existing results' if args.no_run else args.engine})\n\n"
                         + validate_results.markdown(reports))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
