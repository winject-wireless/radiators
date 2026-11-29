"""Tests for the viewer-free validation (scripts/validate_results.py, scripts/validate.py).

No openEMS run: each test builds a small result folder in the layout both engines
write, then breaks one thing and expects exactly that check to fail.
"""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import validate  # noqa: E402
import validate_results as vr  # noqa: E402

FREQ = [2.40e9, 2.45e9, 2.50e9]
CONFIG = {"schema_version": 2, "name": "fixture", "units": "mm", "geometry": [],
          "simulation": {"id": "fixture", "case_id": "default"}}
GRID = [[2.0, 2.1], [2.2, 2.3]]
RECORD = {"frequency_hz": 2.45e9, "theta_deg": [0, 180], "phi_deg": [0, 180], "directivity_dbi": GRID,
          "max_directivity_dbi": 2.3, "radiated_power_w": 0.99, "radiation_valid": True,
          "radiation_efficiency": 0.99, "efficiency_valid": True, "unit": "dBi",
          "power_balance": {"accepted_w": 1.0, "radiated_w": 0.99, "ratio": 0.99, "lossless_model": True,
                            "lower_limit": 0.95, "upper_limit": 1.02, "valid": True}}
RESULT = {
    "schema_version": 2, "name": "fixture", "input_config": CONFIG, "mesh_total_cells": 1000,
    "s11": {"frequency_hz": FREQ, "real": [0.1, 0.0, 0.1], "imag": [0.0, 0.0, 0.0],
            "logmag_db": [-20.0, -30.0, -20.0], "phase_deg": [0.0, 0.0, 0.0], "vswr": [1.2, 1.0, 1.2]},
    "impedance": {"frequency_hz": FREQ, "real_ohm": [60, 50, 60], "imag_ohm": [1, 0, -1]},
    "patterns": [{"frequency_hz": 2.45e9, "file": "pattern_2450000000Hz.json", "max_directivity_dbi": 2.3,
                  "radiation_efficiency": 0.99, "efficiency_valid": True, "power_balance_valid": True}],
    "diagnostics": {"solver": {"excitation_timesteps": 1000, "max_timesteps": 20000, "executed_timesteps": 2000,
                               "final_energy_db": -45.0, "termination": "converged"},
                    "ports": [{"id": 1, "messages": []}], "lossless_model": True},
    "solver_warnings": [],
}


def write_case(folder, result=RESULT, record=RECORD, config=CONFIG):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "result.json").write_text(json.dumps(result))
    if record is not None:
        (folder / "pattern_2450000000Hz.json").write_text(json.dumps(record))
    if config is not None:
        (folder / "case_config.json").write_text(json.dumps(config))


class ValidateCaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name) / "fixture"

    def tearDown(self):
        self.tmp.cleanup()

    def validate(self, mutate=None, record_mutate=None, allowed=()):
        result, record = copy.deepcopy(RESULT), copy.deepcopy(RECORD)
        if mutate:
            mutate(result)
        if record_mutate:
            record_mutate(record)
        write_case(self.folder, result, record)
        return vr.validate_case(self.folder, allowed)

    def checks(self, report):
        return {(f["check"], f["level"]) for f in report["findings"]}

    def test_good_result_passes(self):
        report = self.validate()
        self.assertEqual(report["status"], "pass", report["findings"])
        self.assertEqual(report["metrics"]["termination"], "converged")
        self.assertAlmostEqual(report["metrics"]["best_s11_db"], -30.0)

    def test_missing_result_fails_and_names_the_log(self):
        self.folder.mkdir(parents=True)
        (self.folder / "runner.log").write_text("starting\nERROR: out of memory\n")
        report = vr.validate_case(self.folder)
        self.assertEqual(report["status"], "fail")
        self.assertIn("out of memory", report["findings"][0]["message"])

    def test_run_that_stopped_at_max_timesteps_fails(self):
        report = self.validate(lambda r: r["diagnostics"]["solver"].update(termination="max_timesteps"))
        self.assertEqual(report["status"], "fail")
        self.assertIn(("solver", "error"), self.checks(report))

    def test_run_that_ended_before_excitation_fails(self):
        report = self.validate(lambda r: r["diagnostics"]["solver"].update(executed_timesteps=500))
        self.assertIn("before the excitation ended", " ".join(f["message"] for f in report["findings"]))

    def test_solver_warning_fails_unless_allowed(self):
        warning = "Port 1 overlaps a conductor"
        self.assertEqual(self.validate(lambda r: r["solver_warnings"].append(warning))["status"], "fail")
        report = self.validate(lambda r: r["solver_warnings"].append(warning), allowed=["overlaps a conductor"])
        self.assertEqual(report["status"], "pass")
        self.assertIn(("warning", "note"), self.checks(report))

    def test_non_finite_s11_fails(self):
        report = self.validate(lambda r: r["s11"]["logmag_db"].__setitem__(1, None))
        self.assertIn(("s11", "error"), self.checks(report))

    def test_mismatched_impedance_grid_fails(self):
        report = self.validate(lambda r: r["impedance"].update(real_ohm=[50]))
        self.assertIn(("impedance", "error"), self.checks(report))

    def test_invalid_far_field_fails(self):
        def zero_power(record):
            record["radiated_power_w"] = 0
            record["radiation_valid"] = False
        report = self.validate(record_mutate=zero_power)
        self.assertIn(("pattern", "error"), self.checks(report))

    def test_far_field_grid_with_a_hole_fails(self):
        report = self.validate(record_mutate=lambda rec: rec["directivity_dbi"][0].__setitem__(0, None))
        self.assertIn(("pattern", "error"), self.checks(report))

    def test_efficiency_above_one_fails(self):
        def over(result):
            result["patterns"][0]["efficiency_valid"] = False
        report = self.validate(over)
        self.assertIn(("power", "error"), self.checks(report))

    def test_lossless_model_that_loses_power_fails(self):
        def lossy(record):
            record["power_balance"].update(ratio=0.77, valid=False)
        report = self.validate(record_mutate=lossy)
        self.assertEqual(report["status"], "fail")
        self.assertIn("0.770", report["findings"][0]["message"])

    def test_no_pattern_fails(self):
        self.assertIn(("pattern", "error"), self.checks(self.validate(lambda r: r.update(patterns=[]))))

    def test_aborted_and_incomplete_postprocessing_fail(self):
        report = self.validate(lambda r: r.update(aborted=True, postprocessing_incomplete=True))
        self.assertEqual(sum(f["check"] == "complete" for f in report["findings"]), 2)

    def test_result_from_another_configuration_is_stale(self):
        result = copy.deepcopy(RESULT)
        other = dict(CONFIG, geometry=[{"shape": "box"}])
        write_case(self.folder, result, RECORD, config=other)
        self.assertIn(("stale", "error"), self.checks(vr.validate_case(self.folder)))

    def test_simulation_bookkeeping_is_not_a_difference(self):
        write_case(self.folder, RESULT, RECORD, config={k: v for k, v in CONFIG.items() if k != "simulation"})
        self.assertEqual(vr.validate_case(self.folder)["status"], "pass")

    def test_pattern_file_name_cannot_escape_the_folder(self):
        def evil(result):
            result["patterns"][0]["file"] = "../pattern.json"
        self.assertIn(("pattern", "error"), self.checks(self.validate(evil)))

    def test_wasm_pattern_record_inline_is_read_without_a_file(self):
        result = copy.deepcopy(RESULT)
        result["patterns"][0]["record"] = copy.deepcopy(RECORD)
        del result["patterns"][0]["file"]
        write_case(self.folder, result, None)
        self.assertEqual(vr.validate_case(self.folder)["status"], "pass")


class CliTests(unittest.TestCase):
    def test_exit_status_and_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp) / "results"
            write_case(results / "good")
            bad = copy.deepcopy(RESULT)
            bad["diagnostics"]["solver"]["termination"] = "aborted"
            write_case(results / "bad", bad)
            report, summary = Path(tmp) / "r.json", Path(tmp) / "s.md"
            code = vr.main([str(results), "--report", str(report), "--summary", str(summary)])
            self.assertEqual(code, 1)
            data = json.loads(report.read_text())
            self.assertEqual({c["case"]: c["status"] for c in data["cases"]}, {"good": "pass", "bad": "fail"})
            self.assertIn("**FAIL**", summary.read_text())
            self.assertEqual(vr.main([str(results / "good")]), 0)

    def test_nothing_to_validate_is_not_a_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(vr.main([tmp]), 2)


class PrepareTests(unittest.TestCase):
    def test_prepare_removes_a_previous_result_so_it_cannot_pass_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp)
            write_case(results / "fixture")
            case = {"output_name": "fixture", "config": CONFIG}
            validate.prepare(results, [(Path("x.json"), case)])
            self.assertFalse((results / "fixture/result.json").exists())
            self.assertFalse(list((results / "fixture").glob("pattern_*.json")))
            self.assertEqual(json.loads((results / "fixture/case_config.json").read_text()), CONFIG)
            self.assertEqual(vr.validate_case(results / "fixture")["status"], "fail")

    def test_list_file_paths_must_be_antenna_configs(self):
        with tempfile.TemporaryDirectory() as tmp:
            listing = Path(tmp) / "list.txt"
            listing.write_text("../../etc/passwd\n")
            args = validate.argparse.Namespace(configs=[], list=listing)
            with self.assertRaises(ValueError):
                validate.config_paths(args)


if __name__ == "__main__":
    unittest.main()
