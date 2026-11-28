"""Convergence harness and validation regression tests (no FDTD run).

These cover the judgement, not the physics: the acceptance criteria, the solver
log parsing, the feed discretization audit and the power-balance check. The
numbers in the fixtures are measured values from real openEMS runs of the
2.45 GHz racetrack loop, with the feed port spanning the conductor centreline
gap (not converging) and limited to the air gap (converging).
"""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "antennas"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from convergence import (TOLERANCES, band_delta, check_case, compare, deep_patch,
                         evaluate, load_ladder, read_case)
from v2_validation import (convergence_warnings, lossless_materials, port_discretization,
                           power_balance, solver_diagnostics, solver_log_warnings)

CONVERGED_SOLVER = {"timestep_s": 1.07e-12, "excitation_timesteps": 5062,
                    "max_timesteps": 20000, "executed_timesteps": 4620,
                    "final_energy_db": -43.97, "termination": "converged"}


def case(name, s11, resistance, reactance, directivity, gain, efficiency, **kw):
    """One ladder step as read_case() returns it."""
    frequencies = [2.40e9, 2.45e9, 2.50e9]
    return {"name": name, "frequency_hz": 2.45e9, "pattern_frequency_hz": 2.45e9,
            "cells": 550000, "mesh_cells": [85, 66, 98], "min_cell_mm": 0.787,
            "s11_frequency_hz": frequencies, "s11_db": [s11 - 0.2, s11, s11 + 0.2],
            "s11_at_db": s11, "resistance_ohm": resistance, "reactance_ohm": reactance,
            "directivity_dbi": directivity, "realized_gain_dbi": gain,
            "efficiency": efficiency, "mismatch_efficiency": 0.62, "power_balance": {},
            "lossless_model": True, "solver": dict(CONVERGED_SOLVER),
            "ports": [], "solver_warnings": [], **kw}


class PatchTests(unittest.TestCase):
    def test_deep_patch_merges_dicts_and_replaces_lists(self):
        base = {"mesh": {"max_cell_mm": 6, "growth_ratio": 1.4},
                "ports": [{"id": 1}], "solver": {"end_criteria": 1e-4}}
        out = deep_patch(base, {"mesh": {"max_cell_mm": 3}, "ports": [{"id": 2}],
                                "solver": None})
        self.assertEqual(out["mesh"], {"max_cell_mm": 3, "growth_ratio": 1.4})
        self.assertEqual(out["ports"], [{"id": 2}])
        self.assertNotIn("solver", out)
        self.assertEqual(base["mesh"]["max_cell_mm"], 6, "base must not be mutated")

    def test_ladder_applies_common_patch_to_every_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "base.json"
            base.write_text(json.dumps({"name": "x", "mesh": {"max_cell_mm": 6},
                                        "solver": {"max_timesteps": 10}}))
            ladder = Path(tmp) / "ladder.json"
            ladder.write_text(json.dumps({
                "name": "ladder", "base": str(base),
                "common": {"solver": {"max_timesteps": 90000}},
                "steps": [{"name": "a", "mesh": {"max_cell_mm": 4}},
                          {"name": "b", "mesh": {"max_cell_mm": 2}}]}))
            name, tolerances, evaluate_hz, cases = load_ladder(ladder)
            self.assertEqual(name, "ladder")
            self.assertEqual(tolerances, TOLERANCES)
            self.assertIsNone(evaluate_hz)
            self.assertEqual([label for label, _ in cases], ["a", "b"])
            for _, config in cases:
                self.assertEqual(config["solver"]["max_timesteps"], 90000)
            self.assertEqual(cases[1][1]["mesh"]["max_cell_mm"], 2)

    def test_ladder_rejects_unknown_tolerance_and_single_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "l.json"
            path.write_text(json.dumps({"name": "l", "config": {}, "steps": [{"name": "a"}]}))
            self.assertRaises(ValueError, load_ladder, path)
            path.write_text(json.dumps({"name": "l", "config": {}, "tolerances": {"nope": 1},
                                        "steps": [{"name": "a"}, {"name": "b"}]}))
            self.assertRaises(ValueError, load_ladder, path)


class CriteriaTests(unittest.TestCase):
    def test_overlapping_feed_ladder_fails_every_criterion_it_should(self):
        # Measured: loop feed spanning the 8 mm centreline gap, 1 mm then 0.5 mm feed mesh.
        rows = compare(case("f1", -4.29, 206.5, 3.8, 2.751, -0.63, 0.899),
                       case("f05", -3.78, 231.9, 19.6, 2.773, -1.41, 0.771), TOLERANCES)
        self.assertAlmostEqual(rows["resistance_percent"], 12.3, places=1)
        self.assertAlmostEqual(rows["reactance_ohm"], 15.8, places=1)
        self.assertAlmostEqual(rows["realized_gain_db"], -0.78, places=2)
        self.assertTrue(any("resistance_percent" in f for f in rows["failures"]))
        self.assertTrue(any("reactance_ohm" in f for f in rows["failures"]))
        self.assertTrue(any("realized_gain_db" in f for f in rows["failures"]))
        self.assertFalse(any("directivity_db" in f for f in rows["failures"]),
                         "directivity alone can look converged while the feed is wrong")

    def test_air_gap_feed_ladder_passes(self):
        # Measured: the same loop with the port limited to its 4 mm air gap.
        rows = compare(case("f1", -4.68, 183.9, -32.4, 2.752, -0.65, 0.9982),
                       case("f05", -4.76, 179.9, -34.6, 2.767, -0.64, 0.9981), TOLERANCES)
        self.assertEqual(rows["failures"], [])
        self.assertLess(abs(rows["resistance_percent"]), 5)
        self.assertLess(abs(rows["reactance_ohm"]), 5)

    def test_s11_null_floor_keeps_a_deep_match_from_failing(self):
        deep = case("deep", -32.0, 50.0, 0.0, 2.1, 2.0, 1.0)
        deeper = case("deeper", -38.0, 50.5, 0.3, 2.1, 2.0, 1.0)
        everywhere, above, at = band_delta(deep, deeper, TOLERANCES["s11_floor_db"])
        self.assertAlmostEqual(everywhere, 6.0, places=6)
        self.assertEqual(above, 0.0)
        self.assertIsNone(at)
        self.assertEqual(compare(deep, deeper, TOLERANCES)["failures"], [])

    def test_efficiency_outside_the_lossless_window_fails_either_way(self):
        self.assertTrue(any("outside" in f for f in
                            check_case(case("low", -4, 200, 5, 2.7, -0.6, 0.771), TOLERANCES)))
        high = check_case(case("high", -4, 200, 5, 2.7, -0.6, 1.08), TOLERANCES)
        self.assertTrue(any("numerical error" in f for f in high))
        self.assertEqual(check_case(case("ok", -4, 200, 5, 2.7, -0.6, 0.998), TOLERANCES), [])

    def test_lossy_model_may_have_low_efficiency(self):
        lossy = case("lossy", -4, 200, 5, 2.7, -0.6, 0.62, lossless_model=False)
        self.assertEqual(check_case(lossy, TOLERANCES), [])

    def test_unconverged_or_warned_run_fails_on_its_own(self):
        truncated = case("short", -4, 200, 5, 2.7, -0.6, 0.9)
        truncated["solver"] = {**CONVERGED_SOLVER, "termination": "max_timesteps",
                               "executed_timesteps": 20000}
        self.assertTrue(any("termination" in f for f in check_case(truncated, TOLERANCES)))
        early = case("early", -4, 200, 5, 2.7, -0.6, 0.99)
        early["solver"] = {**CONVERGED_SOLVER, "executed_timesteps": 900,
                           "termination": "max_timesteps"}
        self.assertTrue(any("excitation timesteps" in f for f in check_case(early, TOLERANCES)))
        warned = case("warned", -4, 200, 5, 2.7, -0.6, 0.99)
        warned["solver_warnings"] = ["Port 1 overlaps 4 of 8 of its own cells with loop-pec"]
        self.assertTrue(any("solver warning" in f for f in check_case(warned, TOLERANCES)))


class ReportTests(unittest.TestCase):
    def write(self, root, label, **kw):
        outdir = root / f"ladder__{label}"
        outdir.mkdir(parents=True)
        pattern = {"frequency_hz": 2.45e9, "mismatch_efficiency": 0.62,
                   "power_balance": {"ratio": kw["efficiency"], "valid": True}}
        (outdir / "pattern_2450000000Hz.json").write_text(json.dumps(pattern))
        (outdir / "result.json").write_text(json.dumps({
            "s11": {"frequency_hz": [2.40e9, 2.45e9, 2.50e9], "logmag_db": [kw["s11"] - 0.2, kw["s11"], kw["s11"] + 0.2]},
            "impedance": {"frequency_hz": [2.40e9, 2.45e9, 2.50e9],
                          "real_ohm": [kw["resistance"]] * 3, "imag_ohm": [kw["reactance"]] * 3},
            "mesh_total_cells": 550000, "mesh_cells": [85, 66, 98],
            "input_config": {"excitation": {"center_hz": 2.45e9}},
            "patterns": [{"frequency_hz": 2.45e9, "file": "pattern_2450000000Hz.json",
                          "max_directivity_dbi": kw["directivity"],
                          "max_realized_gain_dbi": kw["gain"],
                          "radiation_efficiency": kw["efficiency"]}],
            "diagnostics": {"solver": dict(CONVERGED_SOLVER), "lossless_model": True,
                            "mesh": [{"axis": "x", "min_mm": 0.787}], "ports": []},
            "solver_warnings": [],
        }))

    def test_evaluate_reads_results_and_reports_pass_and_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.write(root, "a", s11=-4.68, resistance=183.9, reactance=-32.4,
                       directivity=2.752, gain=-0.65, efficiency=0.9982)
            self.write(root, "b", s11=-4.76, resistance=179.9, reactance=-34.6,
                       directivity=2.767, gain=-0.64, efficiency=0.9981)
            cases = [("a", {}), ("b", {})]
            report, failures, measured = evaluate("ladder", TOLERANCES, None, cases, root)
            self.assertEqual(failures, [])
            self.assertIn("CONVERGED", report)
            self.assertIn("a -> b", report)
            case_a = read_case(root / "ladder__a", None)
            self.assertAlmostEqual(case_a["resistance_ohm"], 183.9)
            self.assertAlmostEqual(case_a["min_cell_mm"], 0.787)
            self.assertEqual([s["name"] for s in measured["steps"]], ["a", "b"])
            self.assertAlmostEqual(measured["steps"][0]["resistance_ohm"], 183.9)
            self.assertEqual(len(measured["refinements"]), 1)

            self.write(root, "c", s11=-3.78, resistance=231.9, reactance=19.6,
                       directivity=2.773, gain=-1.41, efficiency=0.771)
            report, failures, measured = evaluate("ladder", TOLERANCES, None,
                                                cases + [("c", {})], root)
            self.assertIn("NOT CONVERGED", report)
            self.assertTrue(any("c: radiation efficiency" in f for f in failures))
            self.assertTrue(any("reactance_ohm" in f for f in failures))

    def test_changed_step_config_makes_its_stored_result_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for label in ("a", "b"):
                self.write(root, label, s11=-4.7, resistance=180.0, reactance=-33.0,
                           directivity=2.76, gain=-0.64, efficiency=0.998)
                (root / f"ladder__{label}" / "case_config.json").write_text(
                    json.dumps({"solver": {"max_timesteps": 40000}}))
            same = [("a", {"solver": {"max_timesteps": 40000}}),
                    ("b", {"solver": {"max_timesteps": 40000}})]
            _, failures, _ = evaluate("ladder", TOLERANCES, None, same, root)
            self.assertEqual(failures, [])
            # Raising the budget makes the stored results answer another question.
            raised = [(label, {"solver": {"max_timesteps": 90000}}) for label, _ in same]
            report, failures, _ = evaluate("ladder", TOLERANCES, None, raised, root)
            self.assertIn("NOT CONVERGED", report)
            self.assertEqual(len(failures), 2)
            self.assertTrue(all("re-run it with --run" in f for f in failures))

    def test_a_result_without_a_stored_config_is_taken_at_face_value(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for label in ("a", "b"):
                self.write(root, label, s11=-4.7, resistance=180.0, reactance=-33.0,
                           directivity=2.76, gain=-0.64, efficiency=0.998)
            _, failures, _ = evaluate("ladder", TOLERANCES, None,
                                      [("a", {"mesh": {}}), ("b", {"mesh": {}})], root)
            self.assertEqual(failures, [])

    def test_withheld_realized_gain_names_the_efficiency_as_the_cause(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.write(root, "a", s11=-4.7, resistance=180.0, reactance=-33.0,
                       directivity=2.76, gain=-0.64, efficiency=0.998)
            self.write(root, "b", s11=-4.7, resistance=180.0, reactance=-33.0,
                       directivity=2.76, gain=None, efficiency=1.03)
            result = root / "ladder__b" / "result.json"
            payload = json.loads(result.read_text())
            payload["patterns"][0]["efficiency_valid"] = False
            payload["patterns"][0].pop("max_realized_gain_dbi")
            result.write_text(json.dumps(payload))
            _, failures, _ = evaluate("ladder", TOLERANCES, None, [("a", {}), ("b", {})], root)
            gain = [f for f in failures if "realized_gain_db" in f]
            self.assertEqual(len(gain), 1)
            self.assertIn("withheld for b", gain[0])
            self.assertIn("above 100%", gain[0])
            self.assertFalse(any("missing in one of the two runs" in f for f in failures))

    def test_missing_result_is_an_error_without_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertRaises(FileNotFoundError, evaluate, "ladder", TOLERANCES, None,
                              [("a", {}), ("b", {})], Path(tmp))


class SolverLogTests(unittest.TestCase):
    LOG = [
        "FDTD timestep is: 1.07113e-12 s; Nyquist rate: 166 timesteps @2.81202e+09 Hz",
        "Excitation signal length is: 7642 timesteps (8.18559e-09s)",
        "Max. number of timesteps: 20000 ( --> 2.61712 * Excitation signal length)",
        "openEMS::SetupFDTD: Warning, max. number of timesteps is smaller than three times the excitation.",
        "[@        4s] Timestep:          410 || Speed:   32.9 MC/s",
        "RunFDTD: end-criteria of -40dB reached after 6806 timesteps (-42.03dB)",
        "Time for 6806 iterations with 346725 cells : 49.8716 sec",
    ]

    def test_parses_timestep_excitation_and_termination(self):
        solver = solver_diagnostics(self.LOG)
        self.assertEqual(solver["excitation_timesteps"], 7642)
        self.assertEqual(solver["max_timesteps"], 20000)
        self.assertEqual(solver["executed_timesteps"], 6806)
        self.assertEqual(solver["final_energy_db"], -42.03)
        self.assertEqual(solver["termination"], "converged")

    def test_met_energy_criterion_is_not_an_early_stop(self):
        # The run stopped at 6806 of a nominal 7642 excitation timesteps, but it
        # stopped because the energy had decayed 42 dB: that is convergence, not
        # truncation, and must not be reported as unreliable.
        warnings = convergence_warnings(solver_diagnostics(self.LOG))
        self.assertFalse(any("before the excitation finished" in w for w in warnings))
        self.assertEqual(warnings, ["Maximum timesteps is below three times the excitation length."])

    def test_run_shorter_than_the_excitation_without_convergence_is_reported(self):
        solver = {**solver_diagnostics(self.LOG), "termination": "max_timesteps",
                  "executed_timesteps": 3000}
        self.assertTrue(any("before the excitation finished" in w
                            for w in convergence_warnings(solver)))

    def test_max_timesteps_and_abort_and_unknown_termination(self):
        self.assertTrue(any("Maximum timesteps reached" in w for w in convergence_warnings(
            {"termination": "max_timesteps", "executed_timesteps": 20000,
             "excitation_timesteps": 100, "max_timesteps": 20000})))
        self.assertTrue(any("aborted" in w for w in convergence_warnings(
            {"termination": "aborted", "executed_timesteps": 500, "excitation_timesteps": 100})))
        self.assertTrue(any("termination reason unknown" in w for w in convergence_warnings({})))
        self.assertEqual(convergence_warnings(
            {"termination": "converged", "executed_timesteps": 6806,
             "excitation_timesteps": 2000, "max_timesteps": 20000}), [])

    def test_native_warnings_and_unused_excitation_are_fatal(self):
        warnings, fatal = solver_log_warnings(self.LOG, 1)
        self.assertEqual(len(warnings), 1)
        self.assertIsNone(fatal)
        _, fatal = solver_log_warnings(
            ["Warning: Unused primitive (type: Box) detected in property: port_excite_1"], 1)
        self.assertIn("Feed excitation was not used", fatal)
        _, other = solver_log_warnings(
            ["Warning: Unused primitive (type: Box) detected in property: port_excite_2"], 1)
        self.assertIsNone(other)


class PortAuditTests(unittest.TestCase):
    LINES = [[round(-10 + 0.5 * i, 3) for i in range(41)]] * 3

    def port(self, **kw):
        return {"id": 1, "type": "lumped", "direction": "z",
                "start": [0, 0, -4], "stop": [0, 0, 4], **kw}

    def test_long_port_overlapping_metal_is_reported(self):
        metal = lambda point: "loop-pec" if abs(point[2]) > 2 else None
        record, messages = port_discretization(self.LINES, self.port(), 2.45e9, occupied=metal)
        self.assertEqual(record["cells_along_excitation"], 16)
        self.assertEqual(record["cells_transverse"], [0, 0])
        self.assertAlmostEqual(record["length_mm"], 8.0)
        self.assertAlmostEqual(record["length_wavelengths"], 0.0654, places=4)
        self.assertEqual(record["overlapping_conductor_cells"], 8)
        self.assertEqual(record["overlapping_conductors"], ["loop-pec"])
        levels = [level for level, _ in messages]
        self.assertEqual(levels.count("warning"), 2)
        self.assertEqual(levels.count("note"), 1)
        self.assertTrue(any("overlaps 8 of 16" in text for _, text in messages))
        self.assertTrue(any("0.065 wavelengths" in text for _, text in messages))

    def test_air_gap_port_only_notes_its_width(self):
        metal = lambda point: "loop-pec" if abs(point[2]) > 2 else None
        record, messages = port_discretization(self.LINES, self.port(start=[0, 0, -2], stop=[0, 0, 2]),
                                               2.45e9, occupied=metal)
        self.assertEqual(record["overlapping_conductor_cells"], 0)
        self.assertEqual([level for level, _ in messages], ["note"])

    def test_zero_snapped_length_is_an_error(self):
        lines = [[0.0, 10.0, 20.0]] * 3
        record, messages = port_discretization(lines, self.port(start=[0, 0, 1], stop=[0, 0, 2]), 2.45e9)
        self.assertEqual(record["cells_along_excitation"], 0)
        self.assertEqual(messages[0][0], "error")
        self.assertIn("no reference resistance", messages[0][1])

    def test_short_wide_port_is_clean(self):
        record, messages = port_discretization(
            self.LINES, self.port(start=[-2, -2, -1], stop=[2, 2, 1]), 2.45e9,
            occupied=lambda point: None)
        self.assertEqual(messages, [])
        self.assertEqual(record["cells_transverse"], [8, 8])

    def test_non_lumped_port_is_not_judged_as_a_lumped_feed(self):
        record, messages = port_discretization(self.LINES, self.port(type="coaxial"), 2.45e9)
        self.assertEqual(messages, [])
        self.assertEqual(record["type"], "coaxial")

    def test_a_flat_port_face_off_the_grid_is_an_error(self):
        # The 2.45 GHz Yagi on its uniform 1.6 mm grid: the port sits on the
        # conductor axis at y = 14.7, between the lines at 14.4 and 16.0, so
        # openEMS finds no cells and the run produces no fields at all.
        lines = [[358.4, 360.0, 361.6], [12.8, 14.4, 16.0], [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0]]
        record, messages = port_discretization(
            lines, {"id": 1, "type": "lumped", "direction": "z",
                    "start": [360, 14.7, -2], "stop": [360, 14.7, 2]}, 2.45e9)
        self.assertEqual([level for level, _ in messages], ["error"])
        self.assertIn("does not sit on a grid line", messages[0][1])
        self.assertIn("y = 14.7 mm lies between 14.4 and 16", messages[0][1])
        self.assertAlmostEqual(record["off_grid_mm"][1], 0.3)
        # Moved onto the grid and inside the air gap, it is accepted.
        record, messages = port_discretization(
            lines, {"id": 1, "type": "lumped", "direction": "z",
                    "start": [360, 14.4, -0.8], "stop": [360, 14.4, 0.8]}, 2.45e9)
        self.assertEqual([level for level, _ in messages], ["note"])
        self.assertEqual(record["off_grid_mm"], [0.0, 0.0, 0.0])
        self.assertEqual(record["cells_along_excitation"], 1)

    def test_a_flat_face_outside_the_grid_says_so(self):
        # The audit runs before the domain is checked, so the port may be off
        # the grid altogether; naming a line on the wrong side of it would read
        # as nonsense ("y = 200 mm lies between 96 and 96").
        lines = [[358.4, 360.0, 361.6], [12.8, 14.4, 16.0], [-4.0, -2.4, -0.8, 0.8, 2.4, 4.0]]
        _, messages = port_discretization(
            lines, {"id": 1, "type": "lumped", "direction": "z",
                    "start": [360, 200, -0.8], "stop": [360, 200, 0.8]}, 2.45e9)
        self.assertEqual([level for level, _ in messages], ["error"])
        self.assertIn("y = 200 mm is outside the y grid (12.8 to 16)", messages[0][1])

    def test_a_port_with_transverse_extent_need_not_sit_on_a_line(self):
        # Only a face with NO extent has to coincide with a line; a box that
        # spans cells always contains edges to excite.
        lines = [[-1.0, 0.0, 1.0], [-1.0, 0.0, 1.0], [-1.0, 0.0, 1.0]]
        _, messages = port_discretization(
            lines, {"id": 1, "type": "lumped", "direction": "z",
                    "start": [-0.9, -0.9, -1], "stop": [0.9, 0.9, 1]}, 2.45e9)
        self.assertEqual([level for level, _ in messages], [])

    def test_an_unusable_direction_is_reported_rather_than_raised(self):
        for direction in ("Z", "r", ""):
            record, messages = port_discretization(
                self.LINES, self.port(direction=direction), 2.45e9)
            self.assertEqual([level for level, _ in messages], ["error"], direction)
            self.assertIn("needs direction=x, y or z", messages[0][1])
            self.assertEqual(record["direction"], direction)


class PowerBalanceTests(unittest.TestCase):
    def test_lossless_deficit_blames_the_accepted_power(self):
        record, warning = power_balance(1.0, 0.771, True)
        self.assertFalse(record["valid"])
        self.assertAlmostEqual(record["ratio"], 0.771)
        self.assertIn("Power is not conserved", warning)
        self.assertIn("feed discretization", warning)

    def test_above_one_is_the_existing_non_physical_warning(self):
        record, warning = power_balance(1.0, 1.1, True)
        self.assertFalse(record["valid"])
        self.assertIn("not physical", warning)

    def test_lossy_model_has_no_lower_limit(self):
        record, warning = power_balance(1.0, 0.4, False)
        self.assertTrue(record["valid"])
        self.assertIsNone(warning)
        self.assertIsNone(record["lower_limit"])

    def test_converged_lossless_run_passes_and_zero_power_is_undefined(self):
        record, warning = power_balance(1.0, 0.998, True)
        self.assertTrue(record["valid"])
        self.assertIsNone(warning)
        record, warning = power_balance(0.0, 0.0, True)
        self.assertIsNone(record["ratio"])
        self.assertIsNone(record["valid"])
        self.assertIsNone(warning)

    def test_lossless_material_detection(self):
        self.assertTrue(lossless_materials({"materials": [{"name": "m", "type": "pec"}]}))
        self.assertTrue(lossless_materials({"materials": [
            {"name": "m", "type": "pec"}, {"name": "d", "type": "dielectric", "epsilon": 4.3}]}))
        self.assertFalse(lossless_materials({"materials": [
            {"name": "d", "type": "dielectric", "epsilon": 4.3, "kappa_s_per_m": 0.02}]}))
        self.assertFalse(lossless_materials({"materials": [
            {"name": "c", "type": "conductive", "conductivity_s_per_m": 5.8e7}]}))
        self.assertFalse(lossless_materials({"materials": [
            {"name": "s", "type": "conducting_sheet", "conductivity_s_per_m": 5.8e7, "thickness_m": 3.5e-5}]}))


if __name__ == "__main__":
    unittest.main()
