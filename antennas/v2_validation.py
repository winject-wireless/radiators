"""Solver convergence, feed discretization and power-balance validation.

Nothing here changes a simulated value. It records what the solver actually did
and what the feed actually looks like on the final grid, and it warns when the
result cannot be trusted. Radiation efficiency is always reported as measured;
it is never clamped or forced towards 100%.

Keep the solver log patterns in step with site/csxcad/js/sim/diagnostics.js and
the feed/power checks in step with site/csxcad/js/sim/model.js and run.js.
"""
import math
import os
import re
import shutil
import sys
import threading

# Radiated power may exceed the accepted power only by numerical noise.
EFFICIENCY_LIMIT = 1.02
# A model built only from PEC and lossless dielectrics must radiate what it
# accepts. Below this, the port is measuring a power it does not deliver.
LOSSLESS_EFFICIENCY_MIN = 0.95
# A lumped port is a point feed. Beyond roughly this fraction of a wavelength
# its voltage path and mid-plane current loop no longer form one consistent
# terminal pair, and accepted power and Zin stop converging with the mesh.
# Measured on the 2.45 GHz racetrack loop: a 4 mm gap (0.033 wavelengths)
# balances its power to 0.2%, an 8 mm one (0.065) to 1% at best.
MAX_PORT_LENGTH_WAVELENGTHS = 0.05
# A port coordinate this close to a grid line counts as on it: openEMS compares
# the box against the grid in absolute coordinates, and configs are written in
# round millimetres, so the slack only has to absorb float formatting.
GRID_TOLERANCE_MM = 1e-6


def keep_field_data_requested(explicit=None, environ=None):
    """Whether the solver's field dumps are kept: --keep-field-data wins, then RADIATORS_KEEP_FIELD_DATA."""
    if explicit is not None:
        return bool(explicit)
    env = os.environ if environ is None else environ
    return str(env.get("RADIATORS_KEEP_FIELD_DATA", "")).lower() in ("1", "true", "yes")


def _tree_bytes(path):
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def remove_field_data(fdtd_path):
    """Delete the solver's working directory once the results are written.

    The run directory holds the near-field box dumps (`nf2ff_E_*.h5`, `nf2ff_H_*.h5`,
    complex E and H on all six faces for every pattern frequency), the port and
    probe time signals and the far-field copy. Everything the editor and the
    runner serve is in `result.json` and `pattern_*Hz.json`; the dumps are only the
    input of the post-processing that has just run. They are the bulk of a run:
    about 260 MB for a small helix, against 130 KB of results.

    Returns the bytes actually freed, or None when there was nothing to remove
    (no such directory, or a symlink, which is never followed). A directory that
    cannot be fully deleted frees only what was removed.
    """
    path = os.fspath(fdtd_path)
    if os.path.islink(path) or not os.path.isdir(path):
        return None
    before = _tree_bytes(path)
    shutil.rmtree(path, ignore_errors=True)
    return before - (_tree_bytes(path) if os.path.exists(path) else 0)


def run_capturing_output(action, echo=None):
    """Run `action`, returning the native stdout/stderr lines it produced.

    openEMS writes its progress, warnings and termination reason from C++ on
    file descriptors 1 and 2, where Python cannot see them. Redirect both into
    a pipe, echo every line onwards so a long run still reports live, and keep
    the lines for parsing.
    """
    echo = sys.stdout if echo is None else echo
    lines = []
    sys.stdout.flush()
    sys.stderr.flush()
    read_fd, write_fd = os.pipe()
    saved = (os.dup(1), os.dup(2))

    def pump():
        pending = b""
        forward = True
        while True:
            try:
                chunk = os.read(read_fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            if forward:
                try:
                    os.write(saved[0], chunk)
                except OSError:
                    # The real stdout has gone (piped into `head`, closed
                    # terminal). Keep draining the pipe anyway: if this thread
                    # stopped reading, openEMS would block forever as soon as
                    # the pipe buffer filled.
                    forward = False
            pending += chunk
            *complete, pending = pending.split(b"\n")
            lines.extend(part.decode("utf-8", "replace") for part in complete)
        if pending:
            lines.append(pending.decode("utf-8", "replace"))

    reader = threading.Thread(target=pump, daemon=True)
    reader.start()
    try:
        os.dup2(write_fd, 1)
        os.dup2(write_fd, 2)
        return action(), lines
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os.dup2(saved[0], 1)
        os.dup2(saved[1], 2)
        os.close(write_fd)
        reader.join(timeout=60)
        # Only close what the pump can no longer touch: a thread still alive
        # here is blocked inside read or write, and closing its descriptors
        # would let it act on whatever is given the same numbers next.
        for fd in ((read_fd, *saved) if not reader.is_alive() else ()):
            os.close(fd)


SOLVER_PATTERNS = (
    ("timestep_s", float, r"FDTD timestep is:\s*([\d.eE+-]+)\s*s"),
    ("excitation_timesteps", int, r"Excitation signal length is:\s*(\d+)\s*timesteps"),
    ("max_timesteps", int, r"Max\. number of timesteps:\s*(\d+)"),
    ("executed_timesteps", int, r"Timestep:\s*(\d+)"),
)


def solver_diagnostics(lines):
    """Parse the openEMS log into the same fields as the browser run path."""
    found = {}
    for line in lines:
        for key, cast, pattern in SOLVER_PATTERNS:
            match = re.search(pattern, line)
            if match:
                found[key] = cast(match.group(1))
        match = re.search(r"end-criteria.*?reached after\s*(\d+)\s*timesteps\s*\(([-\d.]+)dB\)", line, re.I)
        if match:
            found.update(executed_timesteps=int(match.group(1)),
                         final_energy_db=float(match.group(2)), termination="converged")
        match = re.search(r"simulation aborted after\s*(\d+)\s*timesteps\s*\(([-\d.]+)dB\)", line, re.I)
        if match:
            found.update(executed_timesteps=int(match.group(1)),
                         final_energy_db=float(match.group(2)), termination="aborted")
        match = re.search(r"Time for\s*(\d+)\s*iterations", line, re.I)
        if match:
            found["executed_timesteps"] = int(match.group(1))
            found.setdefault("termination", "max_timesteps"
                             if found["executed_timesteps"] >= found.get("max_timesteps", math.inf)
                             else "unknown")
    return found


def solver_log_warnings(lines, driven_id):
    """openEMS's own warnings, plus the fatal unused-excitation case."""
    warnings = []
    fatal = None
    for line in lines:
        message = line.strip()
        if not re.search(r"\bwarning\s*[:,]", message, re.I):
            continue
        if message not in warnings:
            warnings.append(message)
        unused = re.search(r"Unused primitive.*property:\s*port_excite_(\d+)\b", message, re.I)
        if unused and int(unused.group(1)) == int(driven_id) and not fatal:
            fatal = ("Feed excitation was not used by openEMS. Check the feed gap, "
                     "mesh alignment and conductor overlap. " + message)
    return warnings, fatal


def convergence_warnings(solver):
    """Mirror of diagnosticWarnings() in site/csxcad/js/sim/diagnostics.js."""
    warnings = []
    executed = solver.get("executed_timesteps")
    excitation = solver.get("excitation_timesteps")
    maximum = solver.get("max_timesteps")
    if solver.get("termination") == "converged":
        # The energy criterion is relative to the peak energy, so whatever is
        # left of a Gaussian excitation when it is met is already below it.
        pass
    elif excitation and executed is not None and executed < excitation:
        warnings.append("Run ended before the excitation finished; S11, impedance and "
                        "far-field results are not reliable.")
    elif solver.get("termination") == "max_timesteps":
        warnings.append("Maximum timesteps reached without confirmed energy convergence.")
    elif solver.get("termination") == "aborted":
        warnings.append("Run aborted before confirmed convergence.")
    elif solver.get("termination") is None:
        warnings.append("Solver termination reason unknown: no end-criteria or iteration "
                        "count was reported.")
    if excitation and maximum and maximum < 3 * excitation:
        warnings.append("Maximum timesteps is below three times the excitation length.")
    return warnings


def nearest_line(lines, value):
    """openEMS snaps a coordinate to its nearest grid line (SnapToMeshLine)."""
    value = float(value)
    return min(range(len(lines)), key=lambda i: abs(float(lines[i]) - value))


def lossless_materials(config):
    """True when no material in the model can dissipate power."""
    for material in config.get("materials", []):
        kind = material.get("type")
        if kind == "pec" or (kind == "lumped_rlc" and "resistance_ohm" not in material):
            continue
        if kind == "dielectric" and float(material.get("kappa_s_per_m", 0)) == 0:
            continue
        return False
    return True


def bracketing_lines(lines, value):
    """The grid lines either side of `value`, or None when it is off the grid.

    A port can be audited before the domain is checked, so `value` may lie
    outside this axis entirely; say so rather than naming a line on the wrong
    side of it.
    """
    below = [v for v in lines if v <= value + GRID_TOLERANCE_MM]
    above = [v for v in lines if v >= value - GRID_TOLERANCE_MM]
    return (max(below) if below else None, min(above) if above else None)


def port_discretization(mesh_lines, port, f0_hz, occupied=None):
    """Describe a lumped port as the final grid sees it, and judge it.

    `mesh_lines` is the per-axis list of grid lines in mm, `occupied` an
    optional callable taking a point in mm and returning the name of the
    material primitive there, so the overlap of a port with its conductors can
    be reported. Returns (record, warnings).
    """
    direction = port.get("direction", port.get("excitation_direction", "z"))
    if direction not in ("x", "y", "z"):
        return ({"port_id": port.get("id"), "type": port.get("type"), "direction": direction},
                [("error", f"Port {port.get('id')} has direction {direction!r}; "
                           "a lumped port needs direction=x, y or z.")])
    axis = "xyz".index(direction)
    start = [float(v) for v in port["start"]]
    stop = [float(v) for v in port["stop"]]
    low = [min(a, b) for a, b in zip(start, stop)]
    high = [max(a, b) for a, b in zip(start, stop)]
    indices = [(nearest_line(mesh_lines[n], low[n]), nearest_line(mesh_lines[n], high[n]))
               for n in range(3)]
    cells = [j - i for i, j in indices]
    snapped_low = [float(mesh_lines[n][i]) for n, (i, _) in enumerate(indices)]
    snapped_high = [float(mesh_lines[n][j]) for n, (_, j) in enumerate(indices)]
    wavelength_mm = 299792458.0 / float(f0_hz) * 1000.0
    length_mm = snapped_high[axis] - snapped_low[axis]
    transverse = [cells[n] for n in range(3) if n != axis]
    # How far the port had to be moved to reach the grid it is reported on.
    # openEMS does NOT snap: a zero-thickness face lying strictly between two
    # lines encloses no primary edge, so the excitation box is simply unused.
    offsets = [max(abs(snapped_low[n] - low[n]), abs(snapped_high[n] - high[n])) for n in range(3)]
    record = {
        "port_id": int(port.get("id", port.get("port_number", 1))),
        "type": port.get("type"),
        "direction": "xyz"[axis],
        "snapped_start_mm": snapped_low,
        "snapped_stop_mm": snapped_high,
        "off_grid_mm": [o if o > GRID_TOLERANCE_MM else 0.0 for o in offsets],
        "cells": cells,
        "cells_along_excitation": cells[axis],
        "cells_transverse": transverse,
        "length_mm": length_mm,
        "length_wavelengths": length_mm / wavelength_mm if wavelength_mm else None,
        "overlapping_conductor_cells": None,
        "overlapping_conductors": None,
    }
    messages = []
    name = f"Port {record['port_id']}"
    if port.get("type") not in ("lumped", "lumped_port"):
        return record, messages
    if cells[axis] < 1:
        messages.append(("error", f"{name} snaps to zero length along {record['direction']}: openEMS "
                        "skips its lumped element, so the port has no reference resistance "
                        "and the result is meaningless. Align the port with grid lines."))
        return record, messages
    # A port with no extent along an axis must SIT ON a line of that axis.
    # openEMS takes the box as given, so a zero-thickness face between two
    # lines contains no edge to excite: the run then reports "Unused primitive
    # ... port_excite_<n>", every energy sample is zero, and nothing else in
    # the output looks wrong. A uniform grid is built from the domain alone,
    # with no line added for geometry or ports, so this is easy to hit there.
    flat = [n for n in range(3) if cells[n] == 0 and record["off_grid_mm"][n]]
    if flat:
        def between(n):
            below, above = bracketing_lines(mesh_lines[n], low[n])
            axis_name = "xyz"[n]
            if below is None or above is None:
                return (f"{axis_name} = {low[n]:.6g} mm is outside the {axis_name} grid "
                        f"({min(mesh_lines[n]):.6g} to {max(mesh_lines[n]):.6g})")
            return f"{axis_name} = {low[n]:.6g} mm lies between {below:.6g} and {above:.6g}"
        where = ", ".join(between(n) for n in flat)
        messages.append(("error",
            f"{name} has no extent along {', '.join('xyz'[n] for n in flat)} and does not sit on a "
            f"grid line of {'that axis' if len(flat) == 1 else 'those axes'}: {where}. openEMS will "
            "find no cells for the excitation and the run will produce no fields. Move the port onto "
            "the grid, or use grid_mode 'feature', which adds lines at the port."))
        return record, messages
    if any(n == 0 for n in transverse):
        def cell_width(n):
            k = max(indices[n][0], 1)
            return f"{mesh_lines[n][k] - mesh_lines[n][k - 1]:.3g}"
        width = [cell_width(n) for n in range(3) if n != axis]
        messages.append(("note",
            f"{name} has no transverse extent, so its feed cross-section is whatever one "
            f"mesh cell happens to be (about {' x '.join(width)} mm here). Input impedance, "
            "accepted power and radiation efficiency then change with every mesh change "
            "instead of converging, unless the feed cells stay comparable to the width of "
            "the conductor it feeds."))
    if record["length_wavelengths"] and record["length_wavelengths"] > MAX_PORT_LENGTH_WAVELENGTHS:
        messages.append(("warning",
            f"{name} spans {length_mm:.3g} mm ({record['length_wavelengths']:.3f} wavelengths, "
            f"{cells[axis]} cells) along {record['direction']}. Its voltage is integrated over "
            "the whole span while its current is sampled on one mid-plane loop, so accepted "
            "power and Zin are only approximate and drift as the feed mesh changes. Model the "
            f"feed as a gap shorter than {MAX_PORT_LENGTH_WAVELENGTHS:.2f} wavelengths "
            f"({MAX_PORT_LENGTH_WAVELENGTHS * wavelength_mm:.2g} mm)."))
    if occupied is not None:
        hits = {}
        total = 0
        # Sample the centre of every cell the port covers, as the solver's
        # material assignment would see it.
        axes = []
        for n, (i, j) in enumerate(indices):
            edges = [float(v) for v in mesh_lines[n][i:j + 1]]
            axes.append([0.5 * (a + b) for a, b in zip(edges, edges[1:])] if len(edges) > 1 else edges)
        for x in axes[0]:
            for y in axes[1]:
                for z in axes[2]:
                    total += 1
                    material = occupied((float(x), float(y), float(z)))
                    if material:
                        hits[material] = hits.get(material, 0) + 1
        record["overlapping_conductor_cells"] = sum(hits.values())
        record["overlapping_conductors"] = sorted(hits)
        if hits:
            messages.append(("warning",
                f"{name} overlaps {sum(hits.values())} of {total} of its own cells with "
                f"{', '.join(sorted(hits))}. openEMS applies a lumped element after the metal, "
                "so the port replaces the conductor in those cells, and how much it replaces "
                "depends on the mesh. Keep the port inside the air gap, clear of the metal."))
    return record, messages


def power_balance(accepted_w, radiated_w, lossless):
    """Compare the power the port delivered with the power that left the box."""
    ratio = None
    if accepted_w not in (None, 0) and radiated_w is not None and math.isfinite(accepted_w):
        ratio = radiated_w / accepted_w
    record = {
        "accepted_w": accepted_w,
        "radiated_w": radiated_w,
        "ratio": ratio,
        "lossless_model": bool(lossless),
        "lower_limit": LOSSLESS_EFFICIENCY_MIN if lossless else None,
        "upper_limit": EFFICIENCY_LIMIT,
        "valid": None,
    }
    if ratio is None:
        return record, None
    if ratio > EFFICIENCY_LIMIT:
        record["valid"] = False
        return record, (
            f"Radiation efficiency {ratio * 100:.1f}% exceeds 100%, which is not physical: "
            "check NF2FF box clearance from the PML (and that no near-field plane is inside "
            "it), that the run converged, and the feed's accepted power. Realized gain is "
            "not reported.")
    if lossless and ratio < LOSSLESS_EFFICIENCY_MIN:
        record["valid"] = False
        return record, (
            f"Power is not conserved: this model has no lossy material, yet only "
            f"{ratio * 100:.1f}% of the accepted power leaves the near-field box. The "
            "accepted power at the port is the likely error (feed discretization), so "
            "radiation efficiency and realized gain are too low. Check the port warnings, "
            "then repeat at a finer mesh to confirm convergence.")
    record["valid"] = True
    return record, None
