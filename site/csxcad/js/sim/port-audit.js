// How the final grid sees a lumped feed, and whether that feed can converge.
// Mirrors port_discretization()/power_balance() in antennas/v2_validation.py:
// keep the thresholds and the messages in step with it.
const C0 = 299792458;

// A lumped port is a point feed. Past this fraction of a wavelength its voltage
// path and its mid-plane current loop stop being one consistent terminal pair.
export const MAX_PORT_LENGTH_WAVELENGTHS = 0.05;
// A port coordinate this close to a grid line counts as on it: openEMS compares
// the box against the grid in absolute coordinates, and configs are written in
// round millimetres, so the slack only has to absorb float formatting.
const GRID_TOLERANCE_MM = 1e-6;
export const LOSSLESS_EFFICIENCY_MIN = 0.95;

export const nearestLine = (lines, value) => {
  let best = 0;
  for (let i = 1; i < lines.length; i++) {
    if (Math.abs(lines[i] - value) < Math.abs(lines[best] - value)) best = i;
  }
  return best;
};

// Python's %g: significant digits without trailing zeros, so the messages match.
const g = (value, digits = 3) => Number(Number(value).toPrecision(digits)).toString();

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = a => Math.sqrt(dot(a, a));

function segmentDistance(point, a, b, { clamp = true } = {}) {
  const ab = sub(b, a), ap = sub(point, a);
  const length2 = dot(ab, ab);
  let t = length2 ? dot(ap, ab) / length2 : 0;
  if (clamp) t = Math.max(0, Math.min(1, t));
  else if (t < 0 || t > 1) return Infinity;
  return norm(sub(point, [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]));
}

// Which conductor, if any, occupies a point: the same shapes CSXCAD tests, for
// the ones that can be checked without a full solid model. Returns
// {name} for a hit, null for empty space, and lists what it could not check.
export function conductorAt(previews, point, { unchecked } = {}) {
  for (const preview of previews ?? []) {
    const shape = preview.shape;
    let hit = false;
    if (shape === "cylinder" || shape === "cylindrical_shell") {
      const distance = segmentDistance(point, preview.start, preview.stop, { clamp: false });
      hit = shape === "cylinder" ? distance <= preview.radius
        : Math.abs(distance - preview.radius) <= (preview.thickness ?? 0) / 2;
    } else if (shape === "wire" || shape === "helix") {
      for (let i = 0; i + 1 < preview.points.length && !hit; i++) {
        hit = segmentDistance(point, preview.points[i], preview.points[i + 1]) <= preview.radius;
      }
    } else if (shape === "sphere" || shape === "spherical_shell") {
      const distance = norm(sub(point, preview.center));
      hit = shape === "sphere" ? distance <= preview.radius
        : Math.abs(distance - preview.radius) <= (preview.thickness ?? 0) / 2;
    } else if (shape === "box" && preview.vertices) {
      const lo = [0, 1, 2].map(i => Math.min(...preview.vertices.map(v => v[i])));
      const hi = [0, 1, 2].map(i => Math.max(...preview.vertices.map(v => v[i])));
      // A rotated box is emitted as a polyhedron; only test the axis-aligned one.
      const aligned = preview.vertices.every(v => v.every((c, i) => c === lo[i] || c === hi[i]));
      if (aligned) hit = point.every((c, i) => c >= lo[i] && c <= hi[i]);
      else unchecked?.add(shape);
    } else {
      unchecked?.add(shape);
    }
    if (hit) return preview.name ?? shape;
  }
  return null;
}

// (record, messages) for one port, each message {level, message} with level
// "error" (the result is meaningless), "warning" or "note".
// The grid lines either side of `value`, or null where it is off the grid: a
// port can be audited before the domain is checked, so `value` may lie outside
// this axis entirely, and naming a line on the wrong side of it reads as
// nonsense ("y = 200 mm lies between 96 and 96").
function bracketingLines(lines, value) {
  const below = lines.filter(v => v <= value + GRID_TOLERANCE_MM);
  const above = lines.filter(v => v >= value - GRID_TOLERANCE_MM);
  return [below.length ? Math.max(...below) : null, above.length ? Math.min(...above) : null];
}

export function portDiscretization(meshLines, port, f0, previews) {
  const direction = port.direction ?? port.excitation_direction ?? "z";
  if (!["x", "y", "z"].includes(direction)) {
    return {
      record: { port_id: port.id, type: port.type, direction },
      messages: [{ level: "error", message: `Port ${port.id} has direction '${direction}'; `
        + "a lumped port needs direction=x, y or z." }],
    };
  }
  const axis = "xyz".indexOf(direction);
  const start = port.start.map(Number), stop = port.stop.map(Number);
  const lo = start.map((v, i) => Math.min(v, stop[i]));
  const hi = start.map((v, i) => Math.max(v, stop[i]));
  const indices = [0, 1, 2].map(i => [nearestLine(meshLines[i], lo[i]), nearestLine(meshLines[i], hi[i])]);
  const cells = indices.map(([i, j]) => j - i);
  const wavelength = (C0 / Number(f0)) * 1000;
  const length = meshLines[axis][indices[axis][1]] - meshLines[axis][indices[axis][0]];
  // How far the port had to move to reach the grid it is reported on. openEMS
  // does NOT snap: a zero-thickness face strictly between two lines encloses
  // no primary edge, so the excitation box is simply unused.
  const offsets = [0, 1, 2].map(n => Math.max(
    Math.abs(meshLines[n][indices[n][0]] - lo[n]), Math.abs(meshLines[n][indices[n][1]] - hi[n])));
  const record = {
    port_id: Math.trunc(Number(port.id ?? port.port_number ?? 1)),
    type: port.type, direction: "xyz"[axis],
    snapped_start_mm: indices.map(([i], n) => meshLines[n][i]),
    snapped_stop_mm: indices.map(([, j], n) => meshLines[n][j]),
    off_grid_mm: offsets.map(o => (o > GRID_TOLERANCE_MM ? o : 0)),
    cells, cells_along_excitation: cells[axis],
    cells_transverse: cells.filter((_, i) => i !== axis),
    length_mm: length,
    length_wavelengths: wavelength ? length / wavelength : null,
    overlapping_conductor_cells: null, overlapping_conductors: null,
  };
  const messages = [];
  const name = `Port ${record.port_id}`;
  if (port.type !== "lumped" && port.type !== "lumped_port") return { record, messages };
  if (cells[axis] < 1) {
    messages.push({ level: "error", message: `${name} snaps to zero length along ${record.direction}: openEMS skips its lumped element, so the port has no reference resistance and the result is meaningless. Align the port with grid lines.` });
    return { record, messages };
  }
  // A port with no extent along an axis must SIT ON a line of that axis.
  // openEMS takes the box as given, so a zero-thickness face between two lines
  // has no edge to excite: the run reports "Unused primitive ... port_excite_<n>",
  // every energy sample is zero, and nothing else in the output looks wrong. A
  // uniform grid is built from the domain alone, adding no line for geometry or
  // ports, so this is easy to hit there.
  const flat = [0, 1, 2].filter(n => cells[n] === 0 && record.off_grid_mm[n]);
  if (flat.length) {
    const where = flat.map(n => {
      const [below, above] = bracketingLines(meshLines[n], lo[n]);
      if (below === null || above === null) {
        return `${"xyz"[n]} = ${g(lo[n], 6)} mm is outside the ${"xyz"[n]} grid `
          + `(${g(Math.min(...meshLines[n]), 6)} to ${g(Math.max(...meshLines[n]), 6)})`;
      }
      return `${"xyz"[n]} = ${g(lo[n], 6)} mm lies between ${g(below, 6)} and ${g(above, 6)}`;
    }).join(", ");
    messages.push({ level: "error", message: `${name} has no extent along `
      + `${flat.map(n => "xyz"[n]).join(", ")} and does not sit on a grid line of `
      + `${flat.length === 1 ? "that axis" : "those axes"}: ${where}. openEMS will find no cells `
      + "for the excitation and the run will produce no fields. Move the port onto the grid, or "
      + "use grid_mode 'feature', which adds lines at the port." });
    return { record, messages };
  }
  if (record.cells_transverse.some(n => n === 0)) {
    const widths = [0, 1, 2].filter(i => i !== axis).map(i => {
      const k = Math.max(indices[i][0], 1);
      return g(meshLines[i][k] - meshLines[i][k - 1]);
    });
    messages.push({ level: "note", message: `${name} has no transverse extent, so its feed cross-section is whatever one mesh cell happens to be (about ${widths.join(" x ")} mm here). Input impedance, accepted power and radiation efficiency then change with every mesh change instead of converging, unless the feed cells stay comparable to the width of the conductor it feeds.` });
  }
  if (record.length_wavelengths > MAX_PORT_LENGTH_WAVELENGTHS) {
    messages.push({ level: "warning", message: `${name} spans ${g(length)} mm (${record.length_wavelengths.toFixed(3)} wavelengths, ${cells[axis]} cells) along ${record.direction}. Its voltage is integrated over the whole span while its current is sampled on one mid-plane loop, so accepted power and Zin are only approximate and drift as the feed mesh changes. Model the feed as a gap shorter than ${MAX_PORT_LENGTH_WAVELENGTHS.toFixed(2)} wavelengths (${g(MAX_PORT_LENGTH_WAVELENGTHS * wavelength, 2)} mm).` });
  }
  if (previews) {
    const unchecked = new Set();
    const centres = indices.map(([i, j], n) => {
      const edges = meshLines[n].slice(i, j + 1);
      return edges.length > 1 ? edges.slice(1).map((v, k) => 0.5 * (v + edges[k])) : edges;
    });
    const hits = new Map();
    let total = 0;
    for (const x of centres[0]) {
      for (const y of centres[1]) {
        for (const z of centres[2]) {
          total++;
          const material = conductorAt(previews, [x, y, z], { unchecked });
          if (material) hits.set(material, (hits.get(material) ?? 0) + 1);
        }
      }
    }
    const count = [...hits.values()].reduce((a, b) => a + b, 0);
    record.overlapping_conductor_cells = count;
    record.overlapping_conductors = [...hits.keys()].sort();
    record.unchecked_shapes = [...unchecked].sort();
    if (count) {
      messages.push({ level: "warning", message: `${name} overlaps ${count} of ${total} of its own cells with ${record.overlapping_conductors.join(", ")}. openEMS applies a lumped element after the metal, so the port replaces the conductor in those cells, and how much it replaces depends on the mesh. Keep the port inside the air gap, clear of the metal.` });
    }
    if (unchecked.size) {
      messages.push({ level: "note", message: `${name} could not be checked against ${record.unchecked_shapes.join(", ")} geometry; confirm by hand that the port lies in the air gap.` });
    }
  }
  return { record, messages };
}

export const losslessMaterials = config => (config?.materials ?? []).every(m =>
  m.type === "pec" || (m.type === "dielectric" && Number(m.kappa_s_per_m ?? 0) === 0) || (m.type === "lumped_rlc" && m.resistance_ohm === undefined));

// Compare the power the port delivered with the power that crossed the box.
export function powerBalance(accepted, radiated, lossless, limit) {
  const ratio = accepted && Number.isFinite(accepted) && radiated !== null ? radiated / accepted : null;
  const record = {
    accepted_w: accepted, radiated_w: radiated, ratio,
    lossless_model: !!lossless,
    lower_limit: lossless ? LOSSLESS_EFFICIENCY_MIN : null,
    upper_limit: limit, valid: null,
  };
  if (ratio === null || !Number.isFinite(ratio)) return { record, warning: null };
  if (ratio > limit) {
    record.valid = false;
    return { record, warning: null };  // the caller already reports >100% as non-physical
  }
  if (lossless && ratio < LOSSLESS_EFFICIENCY_MIN) {
    record.valid = false;
    return {
      record,
      warning: `Power is not conserved: this model has no lossy material, yet only ${(ratio * 100).toFixed(1)}% of the accepted power leaves the near-field box. The accepted power at the port is the likely error (feed discretization), so radiation efficiency and realized gain are too low. Check the port warnings, then repeat at a finer mesh to confirm convergence.`,
    };
  }
  record.valid = true;
  return { record, warning: null };
}
