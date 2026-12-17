"""Temporal truncation sensitivity; never changes the FDTD run or raw spectra."""
import numpy as np

POWER_TOLERANCE = 0.10
S11_TOLERANCE = 0.01
TAIL_FRACTION = 0.10
LOSSLESS_TOLERANCE = 0.05


def _tail(data, weights, freq, excitation_end, cutoff):
    out = np.zeros(len(freq), dtype=complex)
    for time, values, weight in zip(data.ui_time, data.ui_val, weights):
        if not weight:
            continue
        time, values = np.asarray(time), np.asarray(values)
        if len(time) < 2 or len(time) != len(values) or time[-1] <= excitation_end:
            raise ValueError("Insufficient probe samples after excitation")
        dt = time[1] - time[0]
        if not np.isfinite(dt) or dt <= 0:
            raise ValueError("Invalid probe timestep")
        selected = time > cutoff
        if not np.any(selected):
            raise ValueError("No samples in the truncated interval")
        ts, vs = time[selected], values[selected]
        # Match openEMS pulse DFT scaling and each probe's own time stamps.
        for k, f in enumerate(freq):
            out[k] += weight * 2 * dt * np.sum(vs * np.exp(-2j * np.pi * f * ts))
    return out


def port_reliability(port, freq, solver, kind):
    freq = np.asarray(freq, dtype=float)
    result = {"frequency_hz": freq.tolist(), "method": "post_excitation_tail_10_percent",
              "tail_fraction": TAIL_FRACTION, "minimum_observed_post_excitation_cycles": 1,
              "accepted_power_relative_tolerance": POWER_TOLERANCE,
              "s11_absolute_tolerance": S11_TOLERANCE,
              "accepted_power_relative_error": [None] * len(freq),
              "s11_complex_absolute_error": [None] * len(freq),
              "reliable": [None] * len(freq)}
    try:
        end = float(solver["timestep_s"]) * int(solver["excitation_timesteps"])
        if end <= 0 or not np.isfinite(end):
            raise ValueError("Unknown excitation duration")
        u, i = port.u_data, port.i_data
        if kind in ("coaxial", "msl"):
            if len(u.ui_time) != 3 or len(i.ui_time) != 2:
                raise ValueError("Unsupported transmission-line probe layout")
            uw, iw = [0, 1, 0], [0.5, 0.5]
        elif kind in ("lumped", "lumped_port"):
            uw, iw = [1] * len(u.ui_time), [1] * len(i.ui_time)
        else:
            raise ValueError("Unsupported port type")
        last = min(float(x[-1]) for x in list(u.ui_time) + list(i.ui_time))
        if last <= end:
            raise ValueError("No complete post-excitation window")
        cutoff = last - TAIL_FRACTION * (last - end)
        result["cutoff_time_s"] = cutoff
        U, I = np.asarray(port.uf_tot), np.asarray(port.if_tot)
        Ut = U - _tail(u, uw, freq, end, cutoff)
        It = I - _tail(i, iw, freq, end, cutoff)
        zref = np.asarray(port.Z_ref)
        with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
            P = 0.5 * np.real(U * np.conj(I))
            Pt = 0.5 * np.real(Ut * np.conj(It))
            G = (U - zref * I) / (U + zref * I)
            Gt = (Ut - zref * It) / (Ut + zref * It)
            pe = np.abs(P - Pt) / np.abs(P)
            ge = np.abs(G - Gt)
        result["accepted_power_relative_error"] = [float(x) if np.isfinite(x) else None for x in pe]
        result["s11_complex_absolute_error"] = [float(x) if np.isfinite(x) else None for x in ge]
        result["reliable"] = [bool(np.isfinite(a) and np.isfinite(b) and p > 0 and pt > 0
                                   and abs(g) <= 1 + 1e-9 and a <= POWER_TOLERANCE and b <= S11_TOLERANCE
                                   and f > 0 and (last - end) * f >= 1)
                              for a, b, p, pt, g, f in zip(pe, ge, P, Pt, G, freq)]
    except (AttributeError, KeyError, TypeError, ValueError, IndexError, ArithmeticError) as exc:
        result["unavailable_reason"] = str(exc)
    return result


def assess_efficiency(raw, reliable, lossless, radiation_valid, balance_valid):
    """Return displayed efficiency, validity and whether normalization was used."""
    if raw is None or not np.isfinite(raw) or raw <= 0 or not radiation_valid or reliable is not True:
        return raw, False, False
    if lossless and abs(raw - 1) <= LOSSLESS_TOLERANCE + 1e-12:
        return 1.0, True, True
    valid = bool(balance_valid is True and raw <= 1.0)
    return raw, valid, False


def warning(record):
    flags = record["reliable"]
    bad = flags.count(False)
    unknown = flags.count(None)
    if bad or unknown:
        return (f"Port temporal reliability: {bad} of {len(flags)} frequency samples unstable, "
                f"{unknown} unavailable (tail-window sensitivity, not an error bound).")
    return None
