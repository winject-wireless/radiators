// Pure tessellation of *resolved* schema v2 components (no three.js here so
// the same code runs in node checks). Mirrors antennas/v2_geometry.py:
// transform = rotate X, then Y, then Z (degrees), then translate.

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const unit = a => { const n = len(a); if (!n) throw Error("Zero-length axis"); return mul(a, 1 / n); };

export function vec3(v, label) {
  if (!Array.isArray(v) || v.length !== 3 || v.some(x => typeof x !== "number" || !Number.isFinite(x))) {
    throw Error(label + " must contain 3 finite coordinates");
  }
  return v;
}
export function positive(v, label) {
  const x = Number(v);
  if (typeof v === "boolean" || !Number.isFinite(x) || x <= 0) throw Error(label + " must be positive");
  return x;
}

// Resolved native coax geometry. Both endpoints describe the cable axis.
export function coaxPortSpec(p) {
  const a=vec3(p.start,"coax.start"), b=vec3(p.stop,"coax.stop");
  const axis=["x","y","z"].indexOf(p.propagation_direction);
  if(axis<0)throw Error("Coax propagation direction must be x/y/z");
  const length=Math.abs(b[axis]-a[axis]), sign=Math.sign(b[axis]-a[axis]);
  if(!length||a.some((v,i)=>i!==axis&&v!==b[i]))throw Error("Coax endpoints must lie on its propagation axis and have nonzero length");
  const ri=positive(p.inner_radius,"coax.inner_radius"), ro=positive(p.outer_inner_radius,"coax.outer_inner_radius"), rs=positive(p.outer_radius,"coax.outer_radius");
  if(!(ri<ro&&ro<rs))throw Error("Coax radii must satisfy 0 < inner < outer_inner < outer");
  const feed=p.feed_shift_mm??0, measurement=p.measurement_shift_mm??length/2;
  if(!Number.isFinite(feed)||feed<0||feed>=length)throw Error("Coax feed shift must be in [0, length)");
  if(!Number.isFinite(measurement)||measurement<=0||measurement>=length)throw Error("Coax measurement shift must be strictly inside the line");
  if((p.excite??p.enabled??false)&&measurement<=feed)throw Error("Coax measurement plane must follow the excitation plane");
  const step=p.radial_mesh_mm??Math.min(ri,ro-ri,rs-ro)/3;
  positive(step,"coax.radial_mesh_mm");
  const lo=a.map((v,i)=>Math.min(v,b[i])-(i===axis?0:rs)),hi=a.map((v,i)=>Math.max(v,b[i])+(i===axis?0:rs));
  const at=d=>a[axis]+sign*d;
  return {a,b,axis,length,ri,ro,rs,feed,measurement,step,lo,hi,feedPosition:at(feed),measurementPosition:at(measurement)};
}
export function portBounds(p) {
  if(p.type==="coaxial"){const {lo,hi}=coaxPortSpec(p);return [lo,hi];}
  return [p.start.map((v,i)=>Math.min(v,p.stop[i])),p.start.map((v,i)=>Math.max(v,p.stop[i]))];
}
export function coaxCharacteristicOhm(p,epsilon=1,mue=1){
  const {ri,ro}=coaxPortSpec(p);
  return 376.730313668/(2*Math.PI)*Math.sqrt(positive(mue,"coax.mu")/positive(epsilon,"coax.epsilon"))*Math.log(ro/ri);
}

export function rotationMatrix(deg) {
  const [r, p, y] = vec3(deg, "rotation").map(d => d * Math.PI / 180);
  const cx = Math.cos(r), sx = Math.sin(r), cy = Math.cos(p), sy = Math.sin(p), cz = Math.cos(y), sz = Math.sin(y);
  // Rz @ Ry @ Rx
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}
export function transformer(g) {
  const t = g.transform || {};
  const m = rotationMatrix(t.rotate_deg || [0, 0, 0]);
  const shift = vec3(t.translate || [0, 0, 0], "transform.translate");
  return p => [
    m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + shift[0],
    m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + shift[1],
    m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + shift[2],
  ];
}
// Ports and refinement boxes must stay aligned to the Cartesian FDTD grid.
// Use an exact signed permutation (no tiny sin/cos residual mesh planes).
export function gridTransform(object, label="Object") {
  const t=object.transform??{};
  const rot=vec3(t.rotate_deg??[0,0,0],label+" rotation");
  if(rot.some(v=>Math.abs(v/90-Math.round(v/90))>1e-9))
    throw Error(label+" supports rotations in 90° steps only");
  const m=rotationMatrix(rot.map(v=>Math.round(v/90)*90)).map(row=>row.map(v=>Math.round(v)||0));
  const shift=vec3(t.translate??[0,0,0],label+" translation");
  return {
    fwd:p=>m.map((row,i)=>row.reduce((s,v,j)=>s+v*p[j],shift[i])),
    inv:p=>[0,1,2].map(j=>m.reduce((s,row,i)=>s+row[j]*(p[i]-shift[i]),0)),
    dir:p=>m.map(row=>row.reduce((s,v,j)=>s+v*p[j],0)),
    axis:d=>{const k=["x","y","z"].indexOf(d);if(k<0)throw Error(label+" direction must be x/y/z");return "xyz"[m.findIndex(row=>row[k]!==0)];},
    rotated:rot.some(v=>v!==0), shift
  };
}
export function worldPort(p) {
  if(!p?.transform)return p;
  const xf=gridTransform(p,"Port"), {transform,...out}=p;
  out.start=xf.fwd(vec3(p.start,"port.start"));
  out.stop=xf.fwd(vec3(p.stop,"port.stop"));
  for(const k of ["direction","propagation_direction","excitation_direction"])
    if(p[k]!=null)out[k]=xf.axis(p[k]);
  if((p.type==="lumped"||p.type==="lumped_port")&&p.direction==null&&p.excitation_direction==null)out.direction=xf.axis("z");
  return out;
}
export function worldRefinement(r) {
  if(!r?.transform||r.enabled===false)return r;
  const a=vec3(r.start,"refinement.start"), b=vec3(r.stop,"refinement.stop");
  if(a.some((v,i)=>b[i]<=v))throw Error("Refinement stop must exceed start in local coordinates");
  const xf=gridTransform(r,"Refinement"), {transform,...out}=r;
  const u=xf.fwd(a),v=xf.fwd(b);
  out.start=u.map((x,i)=>Math.min(x,v[i]));out.stop=u.map((x,i)=>Math.max(x,v[i]));
  return out;
}

const isRotated = g => (g.transform?.rotate_deg || [0, 0, 0]).some(v => v !== 0);

export function helixPoints(g) {
  const origin = vec3(g.origin, "helix.origin");
  const axis = unit(vec3(g.axis || [0, 0, 1], "helix.axis"));
  const trial = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(sub(trial, mul(axis, dot(trial, axis))));
  const v = cross(axis, u);
  const turns = positive(g.turns, "helix.turns");
  const height = positive(g.height, "helix.height");
  const diameter = positive(g.diameter, "helix.diameter");
  const spt = Math.trunc(Number(g.segments_per_turn ?? 24));
  if (!(spt >= 8 && spt <= 80) || turns * spt > 8000) {
    throw Error("Helix segments_per_turn must be 8..80, total segments <= 8000");
  }
  const count = Math.max(2, Math.ceil(turns * spt));
  const phase = Number(g.phase_deg || 0) * Math.PI / 180;
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = i / count, a = 2 * Math.PI * turns * t + phase;
    return add(add(origin, mul(axis, t * height)),
      add(mul(u, diameter / 2 * Math.cos(a)), mul(v, diameter / 2 * Math.sin(a))));
  });
}

// --- mesh builders ---------------------------------------------------------
class Mesh {
  constructor() { this.p = []; this.i = []; }
  v(pt) { this.p.push(pt); return this.p.length - 1; }
  tri(a, b, c) { this.i.push(a, b, c); }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }
}

function frame(axis) {
  const trial = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(sub(trial, mul(axis, dot(trial, axis))));
  return [u, cross(axis, u)];
}

function ring(mesh, center, u, v, r, n) {
  return Array.from({ length: n }, (_, j) => {
    const a = 2 * Math.PI * j / n;
    return mesh.v(add(center, add(mul(u, r * Math.cos(a)), mul(v, r * Math.sin(a)))));
  });
}
function bridge(mesh, A, B, flip = false) {
  const n = A.length;
  for (let j = 0; j < n; j++) {
    const k = (j + 1) % n;
    if (flip) mesh.quad(A[j], A[k], B[k], B[j]); else mesh.quad(A[j], B[j], B[k], A[k]);
  }
}
function cap(mesh, R, center, flip) {
  const c = mesh.v(center);
  for (let j = 0; j < R.length; j++) {
    const k = (j + 1) % R.length;
    if (flip) mesh.tri(c, R[k], R[j]); else mesh.tri(c, R[j], R[k]);
  }
}
// Latitude bands per hemispherical wire cap; the tests reproduce this
// tessellation exactly when checking the display volume.
export const CAP_RINGS = 4;
// Hemispherical end cap, used to draw a wire the way the solver models it.
// CSXCAD's CSPrimWire is a capsule -- it fills every point within `r` of the
// centreline polyline -- so its metal reaches one radius PAST the first and
// last centreline point. Drawing a flat cap at those points understates the
// conductor by a radius at each end, which is exactly how a lumped port comes
// to be drawn across metal that the picture said was air.
// `flip` follows cap()'s convention for this end of the tube. The latitude
// bridges take the opposite one: (u, v) keeps the tube's handedness, which is
// reversed relative to a cap whose outward axis points back down the tube.
function dome(mesh, R, center, axis, u, v, r, rings = CAP_RINGS, flip = false) {
  let previous = R;
  for (let k = 1; k < rings; k++) {
    const phi = Math.PI / 2 * k / rings;
    const next = ring(mesh, add(center, mul(axis, r * Math.sin(phi))),
                      u, v, r * Math.cos(phi), R.length);
    bridge(mesh, previous, next, !flip);
    previous = next;
  }
  cap(mesh, previous, add(center, mul(axis, r)), flip);
}

function cylinderMesh(mesh, a, b, rOuter, rInner, n = 32, hardCaps = false) {
  const axis = unit(sub(b, a));
  const [u, v] = frame(axis);
  const A = ring(mesh, a, u, v, rOuter, n), B = ring(mesh, b, u, v, rOuter, n);
  // frame() makes u × v point along a -> b. With rings ordered
  // along that axis, the outer wall needs circumferential-first winding.
  // The inner wall and the two annular caps must face out of the material.
  bridge(mesh, A, B, true);
  // Rendering only: duplicate rim vertices so cap normals cannot be averaged
  // into the curved walls. Default tessellation stays welded for geometry checks.
  const capRing = R => hardCaps ? R.map(i => mesh.v(mesh.p[i])) : R;
  if (rInner) {
    const Ai = ring(mesh, a, u, v, rInner, n), Bi = ring(mesh, b, u, v, rInner, n);
    bridge(mesh, Ai, Bi, false);
    bridge(mesh, capRing(Ai), capRing(A), true); // bottom annulus: -axis
    bridge(mesh, capRing(B), capRing(Bi), true); // top annulus: +axis
  } else {
    cap(mesh, capRing(A), a, true);
    cap(mesh, capRing(B), b, false);
  }
}

function sphereMesh(mesh, c, r, lat = 16, lon = 32) {
  const top = mesh.v(add(c, [0, 0, r]));
  const rings = [];
  for (let i = 1; i < lat; i++) {
    const th = Math.PI * i / lat;
    rings.push(Array.from({ length: lon }, (_, j) => {
      const ph = 2 * Math.PI * j / lon;
      return mesh.v(add(c, [r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)]));
    }));
  }
  const bottom = mesh.v(add(c, [0, 0, -r]));
  for (let j = 0; j < lon; j++) mesh.tri(top, rings[0][j], rings[0][(j + 1) % lon]);
  for (let i = 0; i + 1 < rings.length; i++) bridge(mesh, rings[i], rings[i + 1], false);
  const last = rings[rings.length - 1];
  for (let j = 0; j < lon; j++) mesh.tri(bottom, last[(j + 1) % lon], last[j]);
}

// Validation mirrors v2_geometry's polyhedron branch.
export function polyhedronData(g) {
  const verts = g.vertices, faces = g.faces;
  if (!Array.isArray(verts) || verts.length < 4 || verts.length > 20000) throw Error("polyhedron.vertices must be a list of 4..20000 XYZ vertices");
  verts.forEach((v, i) => vec3(v, `polyhedron.vertices[${i}]`));
  if (!Array.isArray(faces) || faces.length < 4 || faces.length > 40000) throw Error("polyhedron.faces must be a list of 4..40000 faces");
  for (const f of faces) {
    if (!Array.isArray(f) || f.length < 3 || !f.every(i => Number.isInteger(i) && i >= 0 && i < verts.length)) {
      throw Error("polyhedron.faces must list >=3 valid vertex indices each");
    }
  }
  return { verts, faces };
}

// Port of v2_geometry.hemisphere_mesh (same lat/azimuth counts as the solver).
export function hemisphereMesh(radius, thickness = null, lat = 10, az = 32) {
  const r = positive(radius, "hemisphere.radius");
  if (thickness !== null && !(thickness > 0 && thickness < r)) {
    throw Error("hemisphere shell thickness must be between 0 and radius");
  }
  const verts = [], faces = [], rings = [];
  for (const rad of thickness === null ? [r] : [r, r - thickness]) {
    const topIndex = verts.length;
    verts.push([0, 0, rad]);
    const sets = [];
    for (let level = 1; level <= lat; level++) {
      const th = (Math.PI / 2) * level / lat;
      const rr = [];
      for (let j = 0; j < az; j++) {
        const ph = 2 * Math.PI * j / az;
        rr.push(verts.length);
        verts.push([rad * Math.sin(th) * Math.cos(ph), rad * Math.sin(th) * Math.sin(ph), rad * Math.cos(th)]);
      }
      sets.push(rr);
    }
    rings.push([topIndex, sets]);
  }
  const [top, outer] = rings[0];
  for (let j = 0; j < az; j++) faces.push([top, outer[0][j], outer[0][(j + 1) % az]]);
  for (let s = 0; s + 1 < outer.length; s++) {
    const a = outer[s], b = outer[s + 1];
    for (let j = 0; j < az; j++) { const n = (j + 1) % az; faces.push([a[j], b[j], b[n]], [a[j], b[n], a[n]]); }
  }
  const lastO = outer[outer.length - 1];
  if (thickness === null) {
    const c = verts.length;
    verts.push([0, 0, 0]);
    for (let j = 0; j < az; j++) faces.push([c, lastO[(j + 1) % az], lastO[j]]);
  } else {
    const [itop, inner] = rings[1];
    for (let j = 0; j < az; j++) faces.push([itop, inner[0][(j + 1) % az], inner[0][j]]);
    for (let s = 0; s + 1 < inner.length; s++) {
      const a = inner[s], b = inner[s + 1];
      for (let j = 0; j < az; j++) { const n = (j + 1) % az; faces.push([a[j], b[n], b[j]], [a[j], a[n], b[n]]); }
    }
    const lastI = inner[inner.length - 1];
    for (let j = 0; j < az; j++) {
      const n = (j + 1) % az;
      // The rim faces toward -Z, opposite the dome's outer surface.
      faces.push([lastO[j], lastI[n], lastO[n]], [lastO[j], lastI[j], lastI[n]]);
    }
  }
  return { verts, faces };
}

export const WIRE_SIDES = 32;

function tubeMesh(mesh, pts, r, sides = WIRE_SIDES) {
  // Keep the original corners; dropping points changes the physical path.
  const P = pts.filter((p, i) => i === 0 || len(sub(p, pts[i - 1])) > 1e-12);
  if (P.length < 2) throw Error("Wire requires two distinct points");
  const dirs = P.slice(1).map((p, i) => unit(sub(p, P[i])));
  let prevU = null, prevRing = null, prevT = null;
  for (let i = 0; i < P.length; i++) {
    const incoming = dirs[Math.max(0, i - 1)], outgoing = dirs[Math.min(i, dirs.length - 1)];
    const sum = add(incoming, outgoing);
    const t = len(sum) > 1e-9 ? unit(sum) : outgoing;
    // Transport the frame with the shortest rotation between tangents.
    let u;
    if (prevU) {
      const k = cross(prevT, t), c = dot(prevT, t);
      u = c > -1 + 1e-9 ? add(prevU, add(cross(k, prevU), mul(cross(k, cross(k, prevU)), 1 / (1 + c)))) : frame(t)[0];
      u = unit(sub(u, mul(t, dot(u, t))));
    } else u = frame(t)[0];
    const v = cross(t, u);
    const bend = sub(outgoing, incoming), bendLen = len(bend);
    const halfCos = Math.sqrt(Math.max(0, (1 + dot(incoming, outgoing)) / 2));
    if (i > 0 && i < P.length - 1 && bendLen > 1e-8 && halfCos > .15) {
      // Inner offset planes meet at a miter; the outside follows the
      // radius sphere at the vertex. Share stationary inner vertices.
      const n = mul(bend, 1 / bendLen);
      const half = Math.acos(Math.min(1, halfCos));
      const steps = Math.max(2, Math.ceil(2 * half / (Math.PI / 12)));
      const fixed = [];
      for (let k = 0; k <= steps; k++) {
        const angle = (2 * k / steps - 1) * half;
        const R = Array.from({length:sides}, (_, j) => {
          const phi = 2 * Math.PI * j / sides;
          const q = add(mul(u, Math.cos(phi)), mul(v, Math.sin(phi)));
          const h = dot(q, n);
          if (h >= -1e-12) {
            if (fixed[j] === undefined) fixed[j] = mesh.v(add(P[i], mul(add(q, mul(n, h * (1 / halfCos - 1))), r)));
            return fixed[j];
          }
          const offset = add(q, add(mul(n, h * (Math.cos(angle) - 1)), mul(t, -h * Math.sin(angle))));
          return mesh.v(add(P[i], mul(offset, r)));
        });
        for (let j = 0; j < sides; j++) {
          const k = (j + 1) % sides, a=prevRing[j], b=prevRing[k], c=R[k], d=R[j];
          if(a!==b&&b!==c&&c!==a)mesh.tri(a,b,c);
          if(a!==c&&c!==d&&d!==a)mesh.tri(a,c,d);
        }
        prevRing = R;
      }
    } else {
      const R = ring(mesh, P[i], u, v, r, sides);
      if (prevRing) bridge(mesh, prevRing, R, true);
      else dome(mesh, R, P[i], mul(t, -1), u, v, r, CAP_RINGS, true);
      prevRing = R;
    }
    prevU = u; prevT = t;
  }
  dome(mesh, prevRing, P[P.length - 1], prevT, prevU, cross(prevT, prevU), r, CAP_RINGS, false);
}

// Visual-only material defaults; never used by the electromagnetic solver.
export function materialOpacity(m) {
  const a=m?.editor_opacity;
  return typeof a==="number"&&Number.isFinite(a)?Math.max(0,Math.min(1,a)):m?.type==="dielectric"?.45:1;
}

// Same-path nested wires: the higher-priority smaller volume defines the
// inner wall of the lower-priority material. Exact matching is deliberate;
// arbitrary intersecting shapes require a full boolean operation.
export function concentricWireInterior(part, others) {
  const path=g=>{
    const shape=g.shape??g.type;
    return shape==="wire"||shape==="helix"?(shape==="wire"?g.points:helixPoints(g)).map(transformer(g)):null;
  };
  const a=path(part);
  if(!a)return null;
  let best=null;
  for(const b of others){
    if(b===part||Number(b.priority??10)<=Number(part.priority??10))continue;
    if(!(b.wire_diameter>0&&b.wire_diameter<=part.wire_diameter))continue;
    const q=path(b);
    if(!q||q.length!==a.length)continue;
    const matches=reverse=>a.every((x,i)=>len(sub(x,q[reverse?q.length-1-i:i]))<1e-7);
    if(!matches(false)&&!matches(true))continue;
    if(!best||b.wire_diameter>best.wire_diameter)best=b;
  }
  return best;
}

// Returns { positions:Float32Array, indices:Uint32Array, flat:boolean }
// for one resolved component. `flat` marks a 2D sheet (zero-thickness box).
export function tessellate(g, { hardCaps = false } = {}) {
  if (!g || typeof g !== "object" || Array.isArray(g)) throw Error("Invalid component");
  const shape = g.shape ?? g.type;
  const T = transformer(g);
  const mesh = new Mesh();
  let flat = false;
  switch (shape) {
    case "box": {
      const a = vec3(g.start, "box.start"), b = vec3(g.stop, "box.stop");
      if (a.some((x, i) => x > b[i])) throw Error("box.start must be <= box.stop");
      const zero = a.map((x, i) => x === b[i]);
      flat = zero.some(Boolean);
      if (zero.filter(Boolean).length > 1) throw Error("box has more than one zero-thickness axis");
      if (flat && isRotated(g)) throw Error("Rotated zero-thickness boxes are unsupported: use a 3D box or a mesh");
      const c = [[a[0], a[1], a[2]], [b[0], a[1], a[2]], [b[0], b[1], a[2]], [a[0], b[1], a[2]],
        [a[0], a[1], b[2]], [b[0], a[1], b[2]], [b[0], b[1], b[2]], [a[0], b[1], b[2]]].map(p => mesh.v(p));
      if (flat) {
        const ax = zero.indexOf(true);
        const q = ax === 2 ? [0, 1, 2, 3] : ax === 1 ? [0, 1, 5, 4] : [0, 3, 7, 4];
        mesh.quad(c[q[0]], c[q[1]], c[q[2]], c[q[3]]);
        mesh.quad(c[q[0]], c[q[3]], c[q[2]], c[q[1]]);
      } else {
        [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
          .forEach(([p, q, r, s]) => mesh.quad(c[p], c[q], c[r], c[s]));
      }
      break;
    }
    case "cylinder":
    case "cylindrical_shell": {
      const a = vec3(g.start, "cylinder.start"), b = vec3(g.stop, "cylinder.stop");
      const r = positive(g.radius, "cylinder.radius");
      if (len(sub(b, a)) === 0) throw Error("cylinder start and stop must differ");
      if (shape === "cylinder") cylinderMesh(mesh, a, b, r, 0, 32, hardCaps);
      else {
        const w = positive(g.thickness, "cylindrical_shell.thickness");
        if (w >= 2 * r) throw Error("cylindrical_shell.thickness must be less than diameter");
        cylinderMesh(mesh, a, b, r + w / 2, r - w / 2, 32, hardCaps);
      }
      break;
    }
    case "sphere":
    case "spherical_shell": {
      const c = vec3(g.center, "sphere.center"), r = positive(g.radius, "sphere.radius");
      if (shape === "spherical_shell") {
        const w = positive(g.thickness, "spherical_shell.thickness");
        if (w >= r) throw Error("spherical_shell thickness must be < radius");
        sphereMesh(mesh, c, r + w / 2);
        const innerStart=mesh.i.length;
        sphereMesh(mesh, c, r - w / 2);
        for(let i=innerStart;i<mesh.i.length;i+=3){const t=mesh.i[i+1];mesh.i[i+1]=mesh.i[i+2];mesh.i[i+2]=t;}
      } else sphereMesh(mesh, c, r);
      break;
    }
    case "polyhedron": {
      // Native CSXCAD Polyhedron; polygon faces are fan-triangulated for display.
      const { verts, faces } = polyhedronData(g);
      const base = mesh.p.length;
      verts.forEach(p => mesh.v(p));
      for (const f of faces) for (let k = 1; k + 1 < f.length; k++) mesh.tri(base + f[0], base + f[k], base + f[k + 1]);
      break;
    }
    case "hemisphere":
    case "hemispherical_shell": {
      const w = shape === "hemispherical_shell" ? positive(g.thickness, "hemispherical_shell.thickness") : null;
      const c = vec3(g.center, "hemisphere.center");
      const { verts, faces } = hemisphereMesh(g.radius, w);
      const base = mesh.p.length;
      verts.forEach(p => mesh.v(add(p, c)));
      faces.forEach(([x, y, z]) => mesh.tri(base + x, base + y, base + z));
      break;
    }
    case "wire":
    case "helix": {
      const pts = shape === "wire" ? g.points : helixPoints(g);
      if (!Array.isArray(pts) || pts.length < 2 || pts.length > 8001) {
        throw Error("wire.points must be list of 2..8001 XYZ vertices");
      }
      pts.forEach((p, i) => vec3(p, `wire.points[${i}]`));
      const r = positive(g.wire_diameter, "wire_diameter") / 2;
      tubeMesh(mesh, pts, r);
      break;
    }
    default:
      throw Error("Unsupported schema v2 shape: " + JSON.stringify(shape));
  }
  const positions = new Float32Array(mesh.p.length * 3);
  mesh.p.forEach((p, k) => { const w = T(p); positions[3 * k] = w[0]; positions[3 * k + 1] = w[1]; positions[3 * k + 2] = w[2]; });
  return { positions, indices: Uint32Array.from(mesh.i), flat };
}

// World-space bounds of the actual tessellated display mesh.
export function displayBounds(parts) {
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  for(const g of Array.isArray(parts)?parts:[parts]){
    const {positions}=tessellate(g);
    for(let i=0;i<positions.length;i++){
      const k=i%3;lo[k]=Math.min(lo[k],positions[i]);hi[k]=Math.max(hi[k],positions[i]);
    }
  }
  if(!lo.every(Number.isFinite))throw Error("No display geometry");
  return [lo,hi];
}

// Exact world AABB of a finite, flat-ended circular cylinder.
export function cylinderBounds(a,b,outerRadius) {
  const d=b.map((v,i)=>v-a[i]), length=Math.hypot(...d);
  if(!(length>0))throw Error("cylinder start and stop must differ");
  const ext=d.map((_,i)=>outerRadius*Math.hypot(d[(i+1)%3],d[(i+2)%3])/length);
  return [a.map((v,i)=>Math.min(v,b[i])-ext[i]),a.map((v,i)=>Math.max(v,b[i])+ext[i])];
}

// Bounds exactly as install_geometry() reports them (used for domain checks).
export function solverBounds(g) {
  const shape = g.shape ?? g.type;
  const T = transformer(g);
  const box = pts => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of pts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
    return [lo, hi];
  };
  if (shape === "box") {
    const a = g.start, b = g.stop;
    return box([[a[0], a[1], a[2]], [b[0], b[1], b[2]], [a[0], b[1], a[2]], [b[0], a[1], a[2]],
      [a[0], a[1], b[2]], [b[0], a[1], b[2]], [a[0], b[1], b[2]], [b[0], b[1], a[2]]].map(T));
  }
  if (shape === "cylinder" || shape === "cylindrical_shell") {
    const outer=g.radius+(shape==="cylindrical_shell"?g.thickness/2:0);
    return cylinderBounds(T(g.start),T(g.stop),outer);
  }
  if (shape === "sphere" || shape === "spherical_shell") {
    const c = T(g.center);
    return [c.map(x => x - g.radius), c.map(x => x + g.radius)];
  }
  if (shape === "wire" || shape === "helix") {
    const pts = (shape === "wire" ? g.points : helixPoints(g)).map(T);
    const r = g.wire_diameter / 2;
    const [lo, hi] = box(pts);
    return [lo.map(x => x - r), hi.map(x => x + r)];
  }
  if (shape === "polyhedron") return box(polyhedronData(g).verts.map(T));
  if (shape === "hemisphere" || shape === "hemispherical_shell") {
    const { verts } = hemisphereMesh(g.radius, shape === "hemispherical_shell" ? g.thickness : null);
    return box(verts.map(p => T(add(p, g.center))));
  }
  throw Error("Unsupported schema v2 shape: " + shape);
}


// Viewport-only surface intersections. Work on the same world-space triangles
// as the solid renderer, not conservative solver bounds. No CSG or model edits.
const seamEps = 1e-6;
const seamBounds = points => [
  [0,1,2].map(k=>Math.min(...points.map(p=>p[k]))),
  [0,1,2].map(k=>Math.max(...points.map(p=>p[k]))),
];
const seamOverlap = (a,b) => a[0].every((x,k)=>x<=b[1][k]+seamEps && b[0][k]<=a[1][k]+seamEps);

export function intersectionMesh(t) {
  const {positions,indices}=t;
  const bounds=[[Infinity,Infinity,Infinity],[-Infinity,-Infinity,-Infinity]];
  for(let i=0;i<positions.length;i++){
    const k=i%3;
    bounds[0][k]=Math.min(bounds[0][k],positions[i]);
    bounds[1][k]=Math.max(bounds[1][k],positions[i]);
  }
  return {positions,indices,bounds,tree:null};
}

function seamTree(mesh) {
  if(mesh.tree)return mesh.tree;
  const vertex=i=>Array.from(mesh.positions.subarray(3*i,3*i+3));
  const faces=[];
  for(let i=0;i<mesh.indices.length;i+=3){
    const p=[0,1,2].map(j=>vertex(mesh.indices[i+j]));
    const n=cross(sub(p[1],p[0]),sub(p[2],p[0]));
    if(len(n)<1e-12)continue;
    faces.push({p,n:unit(n),bounds:seamBounds(p)});
  }
  function build(items){
    const bounds=[[Infinity,Infinity,Infinity],[-Infinity,-Infinity,-Infinity]];
    for(const f of items)for(let k=0;k<3;k++){
      bounds[0][k]=Math.min(bounds[0][k],f.bounds[0][k]);
      bounds[1][k]=Math.max(bounds[1][k],f.bounds[1][k]);
    }
    if(items.length<=8)return {bounds,faces:items};
    const size=sub(bounds[1],bounds[0]),axis=size.indexOf(Math.max(...size));
    items.sort((a,b)=>a.bounds[0][axis]+a.bounds[1][axis]-b.bounds[0][axis]-b.bounds[1][axis]);
    const mid=items.length>>1;
    return {bounds,children:[build(items.slice(0,mid)),build(items.slice(mid))]};
  }
  return mesh.tree=build(faces);
}

// Intersect a triangle with the other's plane, then overlap the two
// intervals on their common line. Parallel/coplanar faces do not define
// a unique intersection curve; their own feature edges remain visible.
function seamCut(f,plane){
  const d=f.p.map(p=>dot(plane.n,sub(p,plane.p[0])));
  if(d.every(v=>v>seamEps)||d.every(v=>v<-seamEps))return [];
  const points=[];
  for(let i=0;i<3;i++){
    const j=(i+1)%3;
    if(Math.abs(d[i])<=seamEps)points.push(f.p[i]);
    if((d[i]<-seamEps&&d[j]>seamEps)||(d[i]>seamEps&&d[j]<-seamEps))
      points.push(add(f.p[i],mul(sub(f.p[j],f.p[i]),d[i]/(d[i]-d[j]))));
  }
  return points;
}
function seamTriangle(a,b){
  const dir=cross(a.n,b.n);
  if(len(dir)<1e-7)return null;
  const axis=unit(dir),p=seamCut(a,b),q=seamCut(b,a);
  if(p.length<2||q.length<2)return null;
  const origin=p[0],project=x=>dot(sub(x,origin),axis);
  const u=p.map(project),v=q.map(project);
  const lo=Math.max(Math.min(...u),Math.min(...v)),hi=Math.min(Math.max(...u),Math.max(...v));
  if(hi-lo<=seamEps)return null;
  return [add(origin,mul(axis,lo)),add(origin,mul(axis,hi))];
}

// AABB-tree traversal avoids comparing all triangles of a long wire with
// all triangles of a neighboring part. Shared budgets bound edit-time work.
export function intersectionSegments(a,b,budget={remaining:200000,segments:50000}){
  if(!seamOverlap(a.bounds,b.bounds)||budget.remaining<=0||budget.segments<=0)return [];
  // Bound tree allocation as well as traversal on dense imported models.
  const buildCost=(a.tree?0:a.indices.length/3)+(b.tree?0:b.indices.length/3);
  if(buildCost>budget.remaining)return [];
  budget.remaining-=buildCost;
  const out=[];
  function visit(x,y){
    if(budget.remaining--<=0||budget.segments<=0||!seamOverlap(x.bounds,y.bounds))return;
    if(x.faces&&y.faces){
      for(const f of x.faces)for(const g of y.faces){
        if(budget.remaining--<=0||budget.segments<=0)return;
        if(!seamOverlap(f.bounds,g.bounds))continue;
        const s=seamTriangle(f,g);
        if(s){out.push(...s[0],...s[1]);budget.segments--;}
      }
    }else if(x.children&&(!y.children||len(sub(x.bounds[1],x.bounds[0]))>=len(sub(y.bounds[1],y.bounds[0])))){
      for(const child of x.children)visit(child,y);
    }else for(const child of y.children)visit(x,child);
  }
  visit(seamTree(a),seamTree(b));
  return out;
}

// Sweep by the first bounding-box axis, then compare only nearby surfaces.
// Return per-pair line segments so selection/visibility remain independent.
export function modelIntersections(meshes,budget={remaining:200000,segments:50000}){
  const sorted=meshes.slice().sort((a,b)=>a.mesh.bounds[0][0]-b.mesh.bounds[0][0]);
  const result=[];
  for(let i=0;i<sorted.length&&budget.remaining>0&&budget.segments>0;i++){
    const a=sorted[i];
    for(let j=i+1;j<sorted.length&&budget.remaining>0&&budget.segments>0;j++){
      const b=sorted[j];
      if(b.mesh.bounds[0][0]>a.mesh.bounds[1][0]+seamEps)break;
      budget.remaining--;
      const positions=intersectionSegments(a.mesh,b.mesh,budget);
      if(positions.length)result.push({a:a.index,b:b.index,positions});
    }
  }
  return result;
}
