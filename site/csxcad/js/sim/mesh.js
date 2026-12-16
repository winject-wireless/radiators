// Mesh generation for in-browser runs: a line-by-line port of CSXCAD's
// python/CSXCAD/SmoothMeshLines.py (pinned commit in wasm/openems/versions.env) and of
// antennas/simulate_v2.py setup_mesh / v2_geometry.add_local_mesh, including the numpy
// semantics they rely on, so the editor produces the same grid as the Python simulator.

import { coaxPortSpec, worldRefinement } from "../geometry.js";

// ---- numpy helpers -------------------------------------------------------
const uniqueSorted = a => {
  const s = [...a].sort((x, y) => x - y);
  return s.filter((v, i) => i === 0 || v !== s[i - 1]);
};
const diff = a => a.slice(1).map((v, i) => v - a[i]);
const mean = a => a.length ? npSum(a) / a.length : NaN;
// numpy.linspace(start, stop, num) with endpoint=True
export function linspace(start, stop, num) {
  if (num === 1) return [start];
  const step = (stop - start) / (num - 1);
  const y = Array.from({ length: num }, (_, i) => i * step + start);
  y[num - 1] = stop;
  return y;
}
// numpy's pairwise summation (float64 add.reduce)
export function npSum(a, lo = 0, n = a.length) {
  if (n < 8) {
    let res = 0;
    for (let i = 0; i < n; i++) res += a[lo + i];
    return res;
  }
  if (n <= 128) {
    const r = a.slice(lo, lo + 8);
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let j = 0; j < 8; j++) r[j] += a[lo + i + j];
    let res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
    for (; i < n; i++) res += a[lo + i];
    return res;
  }
  let n2 = Math.floor(n / 2);
  n2 -= n2 % 8;
  return npSum(a, lo, n2) + npSum(a, lo + n2, n - n2);
}
const powRange = (base, ratio, from, to) => { // base * ratio ** arange(from, to+1)
  const out = [];
  for (let k = from; k <= to; k++) out.push(base * ratio ** k);
  return out;
};

// ---- SmoothMeshLines.py ----------------------------------------------------
export function Unique(l, tol = 1e-7) {
  let u = uniqueSorted(l);
  const dl = diff(u);
  const m = mean(dl);
  const drop = new Set();
  dl.forEach((d, i) => { if (d < m * tol) drop.add(i); });
  if (drop.size) u = u.filter((_, i) => !drop.has(i));
  return u;
}

function SmoothRange(start, stop, start_res, stop_res, max_res, ratio) {
  if (!(ratio > 1)) throw Error("SmoothRange: ratio must be > 1");
  const rng = stop - start;
  const wrap = tmp => [start, ...tmp.slice(1, -1), stop];
  if (rng < max_res && rng < start_res * ratio && rng < stop_res * ratio) return Unique([start, stop]);
  if (start_res >= max_res / ratio && stop_res >= max_res / ratio) {
    const N = Math.ceil(rng / max_res);
    return wrap(linspace(start, stop, N + 1));
  }
  const one_side_taper = (start_res, ratio, max_res) => {
    let res = start_res, pos = 0, N = 0;
    while (res < max_res && pos < rng) { res *= ratio; pos += res; N += 1; }
    if (pos > rng) {
      const l = [];
      for (let n = 0; n <= N; n++) l.push(npSum(powRange(start_res, ratio, 1, n)));
      return l.map(v => v * rng / pos);
    }
    const _ratio = Math.E ** ((Math.log(max_res) - Math.log(start_res)) / N);
    const l = [0];
    pos = 0; res = start_res;
    for (let n = 0; n < N; n++) { res *= _ratio; pos += res; l.push(pos); }
    while (pos < rng) { pos += max_res; l.push(pos); }
    const last = l[l.length - 1];
    return l.map(v => v * rng / last);
  };
  if (start_res < max_res / ratio && stop_res >= max_res / ratio) {
    return wrap(one_side_taper(start_res, ratio, max_res).map(v => start + v));
  }
  if (start_res >= max_res / ratio && stop_res < max_res / ratio) {
    return wrap(one_side_taper(stop_res, ratio, max_res).map(v => stop - v).sort((a, b) => a - b));
  }
  let pos1 = 0, N1 = 0, res = start_res;
  while (res < max_res) { res *= ratio; pos1 += res; N1 += 1; }
  const ratio1 = Math.E ** ((Math.log(max_res) - Math.log(start_res)) / N1);
  pos1 = npSum(powRange(start_res, ratio1, 1, N1));
  let pos2 = 0, N2 = 0;
  res = stop_res;
  while (res < max_res) { res *= ratio; pos2 += res; N2 += 1; }
  const ratio2 = Math.E ** ((Math.log(max_res) - Math.log(stop_res)) / N2);
  pos2 = npSum(powRange(stop_res, ratio2, 1, N2));
  if (pos1 + pos2 < rng) {
    const l = [0];
    for (let n = 1; n <= N1; n++) l.push(l[l.length - 1] + start_res * ratio1 ** n);
    const r = [0];
    for (let n = 1; n <= N2; n++) r.push(r[r.length - 1] + stop_res * ratio2 ** n);
    const left = rng - pos1 - pos2;
    const N = Math.ceil(left / max_res);
    for (let n = 0; n < N; n++) l.push(l[l.length - 1] + max_res);
    const length = l[l.length - 1] + r[r.length - 1];
    const c = Unique([...l, ...r.map(v => length - v)]);
    return wrap(c.map(v => start + v * rng / length));
  }
  const l = [0], r = [0];
  while (l[l.length - 1] + r[r.length - 1] < rng) {
    if (start_res === stop_res) {
      start_res *= ratio; l.push(l[l.length - 1] + start_res);
      stop_res *= ratio; r.push(r[r.length - 1] + start_res);
    } else if (start_res < stop_res) {
      start_res *= ratio; l.push(l[l.length - 1] + start_res);
    } else {
      stop_res *= ratio; r.push(r[r.length - 1] + start_res); // (sic) upstream adds start_res here
    }
  }
  const length = l[l.length - 1] + r[r.length - 1];
  const c = Unique([...l, ...r.map(v => length - v)]);
  return wrap(c.map(v => start + v * rng / length));
}

function CheckSymmetry(lines) {
  const tolerance = 1e-10, NP = lines.length;
  if (NP <= 2) return 0;
  const range = lines[NP - 1] - lines[0], center = 0.5 * (lines[NP - 1] + lines[0]);
  for (let n = 0; n < Math.floor(NP / 2); n++) {
    if (Math.abs((center - lines[n]) - (lines[NP - n - 1] - center)) > range * tolerance) return 0;
  }
  if (NP % 2 === 1 && Math.abs(lines[Math.floor(NP / 2)] - center) > range * tolerance) return 0;
  return NP % 2 === 0 ? 2 : 1;
}

function SnapToLines(lines, ref, tol = 1e-10) {
  if (ref.length < 2) return [...lines];
  const absTol = (ref[ref.length - 1] - ref[0]) * tol;
  return lines.map(v => {
    let i = 0, hi = ref.length; // searchsorted(side="left")
    while (i < hi) { const m = (i + hi) >> 1; if (ref[m] < v) i = m + 1; else hi = m; }
    i = Math.min(Math.max(i, 1), ref.length - 1);
    const left = ref[i - 1], right = ref[i];
    const nearest = v - left <= right - v ? left : right;
    return Math.abs(v - nearest) <= absTol ? nearest : v;
  });
}

export function SmoothMeshLines(lines, max_res, ratio = 1.5, check_symmetry = true) {
  let out = Unique(lines);
  const orig = out;
  const sym = check_symmetry ? CheckSymmetry(out) : 0;
  let center = 0;
  if (sym === 1) { center = 0.5 * (out[out.length - 1] + out[0]); out = out.slice(0, Math.floor(out.length / 2) + 1); }
  else if (sym === 2) { center = 0.5 * (out[out.length - 1] + out[0]); out = out.slice(0, Math.floor(out.length / 2)); }
  let dl = diff(out);
  while (dl.some(d => d > max_res * (1 + 1e-10))) {
    const N = out.length;
    const mx = Math.max(...dl);
    dl = dl.map(d => d <= max_res ? mx * 2 : d);
    let idx = 0;
    for (let i = 1; i < dl.length; i++) if (dl[i] < dl[idx]) idx = i;
    dl = diff(out);
    const start_res = idx > 0 ? dl[idx - 1] : max_res;
    const stop_res = idx < dl.length - 1 ? dl[idx + 1] : max_res;
    const l = SmoothRange(out[idx], out[idx + 1], start_res, stop_res, max_res, ratio);
    out = Unique([...out, ...l]);
    dl = diff(out);
    if (out.length === N) break;
  }
  if (sym === 1) return SnapToLines(Unique([...out, ...out.slice(0, -1).map(v => 2 * center - v)]), orig);
  if (sym === 2) {
    const last = out[out.length - 1];
    const l = SmoothRange(last, 2 * center - last, dl[dl.length - 1], dl[dl.length - 1], max_res, ratio);
    return SnapToLines(Unique([...out, ...l, ...out.map(v => 2 * center - v)]), orig);
  }
  return Unique(out);
}

// ---- simulate_v2.setup_mesh -------------------------------------------------
const AXES = ["x", "y", "z"];
const positive = (v, label) => { const x = Number(v); if (typeof v === "boolean" || !Number.isFinite(x) || x <= 0) throw Error(label + " must be positive"); return x; };
const require = (cond, msg) => { if (!cond) throw Error(msg); };

// Rectilinear grid with CSXCAD semantics: lines are kept sorted and unique.
export class Grid {
  constructor() { this.lines = [[], [], []]; }
  add(axis, values) { this.lines[axis] = uniqueSorted([...this.lines[axis], ...[].concat(values).map(Number)]); }
  set(axis, values) { this.lines[axis] = uniqueSorted(values); }
}

export function meshPriority(value) {
  const p=value??0;
  require(Number.isSafeInteger(p)&&p>=0,"Mesh priority must be a nonnegative safe integer");
  return p;
}

// Resolve overlaps by priority first, then by smallest spacing at equal
// priority. The global maximum cell size remains a hard upper bound.
export function meshTarget(regions,resolution,matches){
  let priority=-1,target=resolution;
  for(const [lo,hi,step,p=0] of regions){
    if(!matches(lo,hi))continue;
    if(p>priority){priority=p;target=Math.min(resolution,step);}
    else if(p===priority)target=Math.min(target,step);
  }
  return target;
}
const intervalTarget=(regions,resolution,a,b)=>meshTarget(regions,resolution,(lo,hi)=>hi>lo&&lo<b&&hi>a);

// Resolve a single spacing target per base cell, independent of input order.
// Region boundaries are snapped outwards to base cell boundaries. Only hard
// feature lines and target transitions survive; global/intermediate grid lines
// inside a refined interval are replaced, not superimposed.
export function refinementSeeds(lines, protectedLines, regions, resolution, maxIntervals=2500) {
  const targets=diff(lines).map((_,i)=>intervalTarget(regions,resolution,lines[i],lines[i+1]));
  if(!targets.some((t,i)=>t<resolution&&(lines[i+1]-lines[i])>t*(1+1e-12)))return null;
  const hard=new Set(protectedLines);
  const cuts=[0];
  for(let i=1;i<lines.length-1;i++)
    if(hard.has(lines[i])||targets[i]!==targets[i-1])cuts.push(i);
  cuts.push(lines.length-1);
  const out=[lines[0]],limit=Math.max(lines.length-1,maxIntervals);
  for(let j=1;j<cuts.length;j++){
    const i=cuts[j-1],left=lines[i],right=lines[cuts[j]],target=targets[i];
    const n=target<resolution?Math.max(1,Math.ceil((right-left)/target*(1-1e-12))):1;
    require(Number.isSafeInteger(n)&&out.length+n-1<=limit,"Refined mesh axis exceeds cell budget");
    out.push(...linspace(left,right,n+1).slice(1));
  }
  return out;
}

export function refineAxis(lines, protectedLines, regions, resolution, growth, maxIntervals=2500){
  const seeds=refinementSeeds(lines,protectedLines,regions,resolution,maxIntervals);
  if(!seeds)return [...lines];
  const out=SmoothMeshLines(seeds,resolution,growth);
  require(out.length-1<=Math.max(lines.length-1,maxIntervals),"Refined mesh axis exceeds cell budget");
  return out;
}

// Grade abrupt transitions without moving fixed planes or creating cells
// smaller than the original minimum. The same candidate policy is used by
// the single-axis helper and the globally budgeted three-axis scheduler.
function gradingCandidate(lines,floor,threshold){
  const widths=diff(lines);
  let best=-1,ratio=threshold,smallOnLeft=false;
  for(let i=0;i<widths.length-1;i++){
    const a=widths[i],b=widths[i+1],big=Math.max(a,b),small=Math.min(a,b);
    if(!(small>0)||big/2<floor*(1-1e-9))continue;
    if(big/small>ratio*(1+1e-9)){ratio=big/small;best=i;smallOnLeft=a<b;}
  }
  if(best<0)return null;
  const i=smallOnLeft?best+1:best,small=widths[smallOnLeft?best:best+1];
  const step=Math.min(widths[i]/2,Math.max(floor,small*threshold));
  const value=smallOnLeft?lines[i]+step:lines[i+1]-step;
  return value>lines[i]&&value<lines[i+1]?{index:i+1,value,ratio}:null;
}

export function gradeMeshLines(lines,growth,maxIntervals=2500){
  const out=[...lines];
  if(out.length<3)return out;
  const floor=Math.min(...diff(out)),threshold=Math.max(growth,Math.SQRT2);
  const limit=Math.max(out.length-1,maxIntervals);
  while(out.length-1<limit){
    const c=gradingCandidate(out,floor,threshold);
    if(!c)break;
    out.splice(c.index,0,c.value);
  }
  return out;
}

// A new plane costs all cells in the two perpendicular dimensions.
// Repeatedly repair the worst affordable transition on ANY axis rather
// than letting X consume the entire shared cell budget before Y and Z.
export function gradeMeshAxes(axes,growth,maxCells,maxIntervals=2500){
  const out=axes.map(a=>[...a]);
  const floors=out.map(a=>Math.min(...diff(a)));
  const threshold=Math.max(growth,Math.SQRT2);
  const candidates=out.map((a,i)=>gradingCandidate(a,floors[i],threshold));
  const counts=out.map(a=>a.length-1);
  let cells=counts.reduce((n,v)=>n*v,1);
  while(cells<maxCells){
    let best=-1,ratio=threshold;
    for(let i=0;i<out.length;i++){
      const c=candidates[i],cost=cells/counts[i];
      if(!c||counts[i]>=maxIntervals||cells+cost>maxCells)continue;
      if(c.ratio>ratio*(1+1e-9)){best=i;ratio=c.ratio;}
    }
    if(best<0)break;
    const c=candidates[best];
    cells+=cells/counts[best];
    out[best].splice(c.index,0,c.value);
    counts[best]++;
    candidates[best]=gradingCandidate(out[best],floors[best],threshold);
  }
  return out;
}

// Partition by actual fixed features and local-spacing changes, not by
// intermediate cells created by the initial global smoothing pass.
export function gradingPartition(base,hard,regions,resolution){
  const targets=diff(base).map((_,i)=>intervalTarget(regions,resolution,base[i],base[i+1]));
  return uniqueSorted([...hard,...base.filter((_,i)=>i>0&&i<base.length-1&&targets[i]!==targets[i-1])]);
}

// Rebuild the freely movable cells between fixed planes. An interval uses
// an envelope growing geometrically from both ends, capped by the local
// resolution, and is scaled to its exact length without going below the
// original minimum. Return null rather than violate a fixed constraint.
export function rebuildGradedAxis(hard,regions,resolution,growth,original,limit=2500){
  hard=uniqueSorted(hard);
  const lengths=diff(hard),n=lengths.length,floor=Math.min(...diff(original));
  if(!(floor>0)||lengths.some(v=>v<floor*(1-1e-8)))return null;
  const targets=lengths.map((_,i)=>intervalTarget(regions,resolution,hard[i],hard[i+1]));
  const caps=lengths.map((v,i)=>Math.min(v,targets[i]));
  const left=caps.map((v,i)=>Math.min(v,i?caps[i-1]:v));
  const right=caps.map((v,i)=>Math.min(v,i+1<n?caps[i+1]:v));
  function span(i){
    const L=lengths[i],T=targets[i],a=left[i],b=right[i];
    if(L<=Math.min(T,a,b)*(1+1e-10))return [L];
    if(L<2*floor*(1-1e-9))return L<=T*(1+1e-9)?[L]:null;
    const maxN=Math.min(limit,Math.floor(L/floor*(1+1e-9)));
    const minN=Math.max(2,Math.ceil(L/T*(1-1e-12)));
    if(maxN<minN||T<floor*(1-1e-9))return null;
    const ramp=(v,j)=>v>=T||j>=Math.log(T/v)/Math.log(growth)?T:v*growth**j;
    const upper=k=>Array.from({length:k},(_,j)=>Math.max(floor,Math.min(T,ramp(a,j),ramp(b,k-j-1))));
    const sum=u=>u.reduce((s,x)=>s+x,0);
    // The envelope sum is nondecreasing in the cell count.
    if(sum(upper(maxN))<L*(1-1e-10))return null;
    let lo=minN,hi=maxN;
    while(lo<hi){
      const mid=Math.floor((lo+hi)/2);
      if(sum(upper(mid))>=L*(1-1e-10))hi=mid;else lo=mid+1;
    }
    const u=upper(lo),total=sum(u),base=lo*floor;
    if(base>L*(1+1e-10))return null;
    const fraction=total>base?Math.min(1,Math.max(0,(L-base)/(total-base))):0;
    return u.map(x=>floor+fraction*(x-floor));
  }
  const widths=lengths.map((_,i)=>span(i));
  if(widths.some(w=>!w))return null;
  // Tighten the larger neighboring edge cell until no further change
  // is possible. Some short, mandatory intervals cannot be split.
  for(let iter=0;iter<80;iter++){
    let changed=false;
    for(let i=0;i<n-1;i++){
      const a=widths[i][widths[i].length-1],b=widths[i+1][0];
      if(a>b*growth*(1+1e-8)){
        const cap=Math.max(floor,b*growth);
        if(cap<right[i]*(1-1e-10)){
          const old=right[i];right[i]=cap;
          const w=span(i);if(w){widths[i]=w;changed=true;}else right[i]=old;
        }
      }else if(b>a*growth*(1+1e-8)){
        const cap=Math.max(floor,a*growth);
        if(cap<left[i+1]*(1-1e-10)){
          const old=left[i+1];left[i+1]=cap;
          const w=span(i+1);if(w){widths[i+1]=w;changed=true;}else left[i+1]=old;
        }
      }
    }
    if(!changed)break;
    if(widths.reduce((s,w)=>s+w.length,0)>limit)return null;
  }
  if(widths.reduce((s,w)=>s+w.length,0)>limit)return null;
  const out=[hard[0]];
  for(let i=0;i<n;i++){
    let v=hard[i];
    for(let j=0;j<widths[i].length-1;j++){v+=widths[i][j];out.push(v);}
    out.push(hard[i+1]);
  }
  // Check actual emitted coordinates, including rounding at the hard plane.
  let k=0;
  for(let i=0;i<n;i++)for(let j=0;j<widths[i].length;j++,k++){
    const w=out[k+1]-out[k];
    if(w<floor*(1-1e-8)||w>targets[i]*(1+1e-8))return null;
  }
  return out;
}

export function maxAdjacentGrowth(axes){
  let worst=1;
  for(const axis of axes){
    const w=diff(axis);
    for(let j=1;j<w.length;j++)worst=Math.max(worst,w[j]/w[j-1],w[j-1]/w[j]);
  }
  return worst;
}

// Prefer a rebuilt grid only when it actually improves the worst ratio
// and fits the total cell budget. The existing split-only result is a
// fallback for tight or inconsistent hard constraints.
export function improveGradedAxes(original,partitions,resolution,growth,maxCells,maxIntervals=2500){
  const baseline=gradeMeshAxes(original,growth,maxCells,maxIntervals);
  const cells=a=>a.reduce((n,v)=>n*(v.length-1),1);
  let best=baseline,worst=maxAdjacentGrowth(best);
  if(worst<=Math.max(growth,Math.SQRT2)*(1+1e-8))return best;
  // Try the requested ratio first, then relax in small deterministic
  // increments. Never exceed the quality of the split-only grid.
  for(let trial=0;trial<=16;trial++){
    const target=growth+trial*0.1;
    if(target>=worst*(1+1e-8))break;
    const candidate=original.map((a,i)=>rebuildGradedAxis(partitions[i].hard,partitions[i].regions,resolution,target,a,maxIntervals));
    if(candidate.some(a=>!a)||cells(candidate)>maxCells)continue;
    const q=maxAdjacentGrowth(candidate);
    if(q<worst*(1-1e-8)){best=candidate;worst=q;}
    if(q<=target*(1+1e-8))break;
  }
  return best;
}

// Boundary: openEMS type (0 PEC, 1 PMC, 2 MUR, 3 PML) and CreateNF2FFBox size
export function boundaryInfo(bc) {
  if (bc === "PEC") return { type: 0, size: 0, mirror: 1 };
  if (bc === "PMC") return { type: 1, size: 0, mirror: 2 };
  if (bc === "MUR") return { type: 2, size: 2, mirror: 0 };
  const m = /^PML_(\d+)$/.exec(String(bc));
  require(m, `Unknown boundary condition ${bc}`);
  return { type: 3, size: Number(m[1]) + 1, mirror: 0 };
}

// Fixed symmetric cross-section lines, independent of the global smoothing limit.
export function rodSections(preview) {
  const a=preview.start,b=preview.stop;
  const delta=a.map((x,i)=>Math.abs(b[i]-x));
  const axis=delta.indexOf(Math.max(...delta));
  if(!delta[axis]||delta.some((d,i)=>i!==axis&&d>delta[axis]*1e-10))return [];
  return [0,1,2].filter(i=>i!==axis).map(i=>[i,(a[i]+b[i])/2,preview.radius]);
}

export function objectMeshSeeds(geometry,previews,maxIntervals=2500,uniform=false,rodInfo=null) {
  const axes=[new Set(),new Set(),new Set()];
  geometry.forEach((g,i)=>{
    if(g.enabled===false||g.mesh==null)return;
    const m=g.mesh;
    require(typeof m==="object"&&!Array.isArray(m),"Object mesh must be an object");
    if(m.enabled===false||m.resolution_xyz_mm!=null)return;
    const priority=meshPriority(m.priority);
    const cells=m.cells_across_radius,step=m.resolution_mm;
    if(cells==null&&step==null)return;
    require(!uniform,"Per-object mesh requires Feature grid mode");
    require(["cylinder","cylindrical_shell"].includes(g.shape??g.type),"Per-object mesh currently supports axis-aligned cylinders and cylindrical shells");
    const sections=rodSections(previews[i]);
    require(sections.length,"Per-object mesh requires a world-axis-aligned cylinder");
    if(cells!=null)require(Number.isInteger(cells)&&cells>=1,"cells_across_radius must be a positive integer");
    if(step!=null)require(typeof step==="number"&&Number.isFinite(step)&&step>0,"Object mesh resolution_mm must be positive");
    const count=step!=null?sections[0][2]/step:cells;
    require(Number.isFinite(count)&&count<=maxIntervals/2,"Per-object mesh axis exceeds cell budget");
    const n=Math.max(1,Math.ceil(count-1e-12));
    for(const [axis,center,radius] of sections){
      if(rodInfo)rodInfo.regions[axis].push([center-radius,center+radius,radius/n,priority]);
      for(let k=-n;k<=n;k++){
        const v=center+radius*k/n;
        axes[axis].add(v);
        if(rodInfo)rodInfo.cuts[axis].push([v,priority]);
      }
      require(axes[axis].size-1<=maxIntervals,"Per-object mesh axis exceeds cell budget");
    }
  });
  return axes.map(s=>uniqueSorted([...s]));
}

// Independent refinement intervals from the same transformed bounds used by
// the native solver. Null axes inherit other mesh constraints.
export function objectMeshRegions(geometry,bounds,uniform=false){
  const axes=[[],[],[]];
  geometry.forEach((g,i)=>{
    const m=g.mesh;
    if(g.enabled===false||!m||m.enabled===false||m.resolution_xyz_mm==null)return;
    const priority=meshPriority(m.priority);
    const xyz=m.resolution_xyz_mm;
    require(Array.isArray(xyz)&&xyz.length===3,"Object mesh resolution_xyz_mm must contain three X/Y/Z entries");
    xyz.forEach((step,k)=>{
      if(step===null)return;
      require(typeof step==="number"&&Number.isFinite(step)&&step>0,"Object mesh XYZ resolution must be positive or null");
      require(!uniform,"Per-object mesh requires Feature grid mode");
      let a=bounds[i][0][k],b=bounds[i][1][k];
      require(Number.isFinite(a)&&Number.isFinite(b)&&a<=b,"Invalid object mesh bounds");
      if(a===b){a-=step/2;b+=step/2;}
      axes[k].push(priority?[a,b,step,priority]:[a,b,step]);
    });
  });
  return axes;
}

// Match optional_wire_planes in antennas/mesh_refinement.py. Wire centerline
// endpoints are optional hints; never move hard material or feed planes.
export function optionalWirePlanes(hard,candidates,regions,resolution){
  const kept=new Set(hard);
  for(const value of uniqueSorted(candidates)){
    const target=meshTarget(regions,resolution,(lo,hi)=>lo<=value&&value<=hi);
    if([...kept].every(other=>Math.abs(value-other)>=target/2))kept.add(value);
  }
  return uniqueSorted([...kept]);
}

// geometryBounds / sourceBounds: [[lo, hi]]; previews: [{start, stop} | {center} | {points}]
// Diagnostics first try the exact solver grid, then retry only budget/axis
// failures with a bounded, line-only grid. No FDTD field arrays are allocated.
export function setupMesh(cfg, geometryBounds, sourceBounds, previews, ports, ds, de, {diagnostic=false}={}) {
  const args=[cfg,geometryBounds,sourceBounds,previews,ports,ds,de];
  try { return setupMeshGrid(...args); }
  catch(e) {
    if(!diagnostic||!/cell budget|too many intervals/i.test(e.message))throw e;
    const result=setupMeshGrid(...args,{diagnostic:true});
    return {...result,solverLimit:e.message};
  }
}

function setupMeshGrid(cfg, geometryBounds, sourceBounds, previews, ports, ds, de, {diagnostic=false}={}) {
  const m = cfg.mesh;
  const resolution = positive(m.resolution_mm ?? m.max_cell_mm ?? 5, "mesh max_cell_mm");
  const growth = Number(m.growth_ratio ?? 1.4);
  require(growth >= 1.01 && growth <= 2, "mesh.growth_ratio must be 1.01..2");
  const grid = new Grid();
  const budget = Math.trunc(Number(m.max_cells ?? 5000000));
  require(Number.isSafeInteger(budget)&&budget>0,"mesh.max_cells must be a positive safe integer");
  const maxCells = diagnostic ? Number.MAX_SAFE_INTEGER : budget;
  const axisLimit = diagnostic ? 20000 : 2500;
  const activeGeometry=(cfg.geometry??[]).filter(g=>g.enabled!==false);
  const uniform=(m.grid_mode??"feature")==="uniform";
  const rodInfo={regions:[[],[],[]],cuts:[[],[],[]]};
  const priorities=[
    ...activeGeometry.filter(g=>g.mesh&&g.mesh.enabled!==false).map(g=>meshPriority(g.mesh.priority)),
    ...(m.refinements??[]).filter(r=>r?.enabled!==false).map(r=>meshPriority(r?.priority))
  ];
  const priorityActive=priorities.some(p=>p>0);
  const fixed=objectMeshSeeds(activeGeometry,previews,Math.min(axisLimit,maxCells),uniform,priorityActive?rodInfo:null);
  const objectRegions=objectMeshRegions(activeGeometry,geometryBounds,uniform);
  if ((m.grid_mode ?? "feature") === "uniform") {
    const step = positive(m.uniform_step_mm ?? resolution, "mesh.uniform_step_mm");
    const counts = [];
    for (let i = 0; i < 3; i++) {
      const n = Math.max(1, Math.ceil((de[i] - ds[i]) / step));
      require(n <= axisLimit, `Uniform grid ${AXES[i]}: too many intervals (${n}; ${diagnostic?"diagnostic":"solver"} limit ${axisLimit})`);
      grid.add(i, linspace(ds[i], de[i], n + 1));
      counts.push(n);
    }
    const cells = counts[0] * counts[1] * counts[2];
    require(cells <= maxCells, `Uniform mesh exceeds cell budget: ${cells}`);
    return { grid, counts, cells };
  }
  require((m.grid_mode ?? "feature") === "feature", "mesh.grid_mode must be 'feature' or 'uniform'");
  for (let i = 0; i < 3; i++) grid.add(i, [ds[i], de[i]]);
  for (const [lo, hi] of [...geometryBounds, ...sourceBounds]) {
    for (let i = 0; i < 3; i++) for (const v of [lo[i], hi[i]]) if (ds[i] < v && v < de[i]) grid.add(i, v);
  }
  const addPointPlanes = p => { for (let i = 0; i < 3; i++) { const v = Number(p[i]); if (ds[i] < v && v < de[i]) grid.add(i, v); } };
  const wirePlanes=[[],[],[]];
  for (const pv of previews) {
    if (pv.start) {
      addPointPlanes(pv.start); addPointPlanes(pv.stop);
      if(pv.thickness>0)for(const [axis,center,r] of rodSections(pv)){
        const inner=r-pv.thickness/2;
        for(const value of [center-inner,center+inner])
          if(ds[axis]<value&&value<de[axis])grid.add(axis,value);
      }
    }
    else if (pv.center) addPointPlanes(pv.center);
    else if (pv.points) {
      for(const p of [pv.points[0],pv.points[pv.points.length-1]])
        for(let i=0;i<3;i++)if(ds[i]<p[i]&&p[i]<de[i])wirePlanes[i].push(Number(p[i]));
    }
  }
  for (const p of ports) { addPointPlanes(p.start); addPointPlanes(p.stop); }
  const regions=[];
  for(const p of ports.filter(p=>p.type==="coaxial")){
    const c=coaxPortSpec(p);
    for(let i=0;i<3;i++){
      if(i===c.axis){
        for(const x of [c.feedPosition,c.measurementPosition])if(ds[i]<x&&x<de[i])grid.add(i,x);
        objectRegions[i].push([c.lo[i],c.hi[i],Math.min(resolution,c.length/8)]);
      }else{
        for(const r of [c.ri,c.ro,c.rs])for(const x of [c.a[i]-r,c.a[i]+r])if(ds[i]<x&&x<de[i])grid.add(i,x);
        objectRegions[i].push([c.lo[i],c.hi[i],c.step]);
      }
    }
  }
  const addRegion=(lo,hi,step,priority=0)=>{
    step=positive(step,"mesh refinement resolution_mm");
    if(step<resolution||priority>0)regions.push([lo,hi,step,priority]);
  };
  if (m.local_min_cell_mm != null) {
    const step = positive(m.local_min_cell_mm, "mesh.local_min_cell_mm");
    const maxSpan = Number(m.auto_refine_max_span_mm ?? 40);
    for (const [lo, hi] of [...geometryBounds, ...sourceBounds]) {
      if (Math.max(...hi.map((v, i) => v - lo[i])) <= maxSpan) addRegion(lo,hi,step);
    }
  }
  for (const local of m.refinements ?? []) {
    if(local?.enabled===false)continue;
    const r=worldRefinement(local);
    require(r.stop.every((v, i) => v > r.start[i]), "mesh refinement stop <= start");
    addRegion(r.start,r.stop,r.resolution_mm,meshPriority(r.priority));
  }
  if(!priorityActive)for(let i=0;i<3;i++)grid.add(i,fixed[i].filter(v=>ds[i]<v&&v<de[i]));
  const boundary = cfg.domain.boundary ?? Array(6).fill("PML_8");
  const bounds = [...geometryBounds, ...sourceBounds];
  const partitions=[];
  for (let i = 0; i < 3; i++) {
    const axisRegions=[...regions.map(([lo,hi,step,p])=>[lo[i],hi[i],step,p]),...objectRegions[i],...rodInfo.regions[i]];
    if(priorityActive)grid.add(i,rodInfo.cuts[i].filter(([v,p])=>ds[i]<v&&v<de[i]&&
      !axisRegions.some(([lo,hi,,q=0])=>q>p&&hi>lo&&lo<=v&&v<=hi)).map(([v])=>v));
    const seeds=optionalWirePlanes(grid.lines[i],wirePlanes[i],axisRegions,resolution);
    grid.set(i,seeds);
    const lines = SmoothMeshLines(seeds, resolution, growth);
    // Keep the default NF2FF faces strictly outside all geometry and ports.
    // Only subdivide a deficient outer margin, retaining existing feature planes.
    for (const side of [0, 1]) {
      const offset = boundaryInfo(boundary[2 * i + side]).size;
      if (!offset) continue;
      const edge = side ? Math.max(...bounds.map(b => b[1][i])) : Math.min(...bounds.map(b => b[0][i]));
      const outside = v => side ? v > edge : v < edge;
      if (lines.filter(outside).length > offset) continue;
      const wall = side ? de[i] : ds[i];
      require(wall !== edge, `NF2FF needs clearance on ${AXES[i]}${side ? "+" : "-"}. Extend the domain beyond the geometry and ports.`);
      require(offset + 1 <= maxCells, "NF2FF boundary exceeds mesh cell budget");
      const margin = seeds.filter(outside).concat(edge).sort((a, b) => a - b);
      const spans = diff(margin);
      const parts = spans.map(() => 1);
      for (let count = spans.length; count < offset + 1; count++) {
        let widest = 0;
        for (let k = 1; k < spans.length; k++) {
          if (spans[k] / parts[k] > spans[widest] / parts[widest]) widest = k;
        }
        parts[widest]++;
      }
      parts.forEach((n, k) => seeds.push(...linspace(margin[k], margin[k + 1], n + 1).slice(1, -1)));
    }
    const baseLines=seeds.length===grid.lines[i].length?lines:SmoothMeshLines(seeds,resolution,growth);
    // Retain enough outer grid planes for the NF2FF surface to remain clear
    // of geometry even if the coarse interior grid is rebuilt.
    const low=boundaryInfo(boundary[2*i]).size,high=boundaryInfo(boundary[2*i+1]).size;
    const hard=[...seeds,...baseLines.slice(0,low+1),...baseLines.slice(baseLines.length-high-1)];
    partitions[i]={hard:gradingPartition(baseLines,hard,axisRegions,resolution),regions:axisRegions};
    grid.set(i,axisRegions.length?refineAxis(baseLines,hard,axisRegions,resolution,growth,Math.min(axisLimit,maxCells)):baseLines);
  }
  const graded=improveGradedAxes(grid.lines,partitions,resolution,growth,maxCells,axisLimit);
  for(let i=0;i<3;i++)grid.set(i,graded[i]);
  const counts = grid.lines.map(l => l.length - 1);
  const cells = counts[0] * counts[1] * counts[2];
  require(cells <= maxCells, `Mesh exceeds cell budget: ${cells} > ${maxCells}`);
  return { grid, counts, cells };
}
