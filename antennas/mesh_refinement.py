"""Priority-based local refinement of a feature-aligned rectilinear grid.

Keep in sync with refinementSeeds in site/csxcad/js/sim/mesh.js. Return one
nonoverlapping set of fixed lines for the normal CSXCAD smoothing pass, or
None if every local spacing constraint is already satisfied.
"""
import math


def refinement_seeds(lines, protected_lines, regions, resolution, max_intervals=2500):
    lines = [float(v) for v in lines]
    targets = []
    for a,b in zip(lines,lines[1:]):
        target = resolution
        for lo,hi,step in regions:
            if step < target and hi > lo and lo < b and hi > a:
                target = step
        targets.append(target)
    if not any(t < resolution and lines[i+1]-lines[i] > t*(1+1e-12)
               for i,t in enumerate(targets)):
        return None
    hard = set(protected_lines)
    cuts = [0] + [i for i in range(1,len(lines)-1)
                  if lines[i] in hard or targets[i] != targets[i-1]] + [len(lines)-1]
    out = [lines[0]]
    limit = max(len(lines)-1,max_intervals)
    for i,j in zip(cuts,cuts[1:]):
        left,right,target = lines[i],lines[j],targets[i]
        count = (right-left)/target*(1-1e-12) if target < resolution else 1
        if not math.isfinite(count):
            raise ValueError("Refined mesh axis exceeds cell budget")
        n = max(1,math.ceil(count))
        if len(out)+n-1 > limit:
            raise ValueError("Refined mesh axis exceeds cell budget")
        step = (right-left)/n
        out.extend(left+k*step for k in range(1,n))
        out.append(right)
    return out



def _grading_candidate(lines, floor, threshold):
    widths = [b-a for a,b in zip(lines,lines[1:])]
    best, ratio, small_on_left = -1, threshold, False
    for i,(a,b) in enumerate(zip(widths,widths[1:])):
        big,small = max(a,b),min(a,b)
        if not small > 0 or big/2 < floor*(1-1e-9):
            continue
        if big/small > ratio*(1+1e-9):
            best,ratio,small_on_left = i,big/small,a<b
    if best < 0:
        return None
    i = best+1 if small_on_left else best
    small = widths[best if small_on_left else best+1]
    step = min(widths[i]/2,max(floor,small*threshold))
    value = lines[i]+step if small_on_left else lines[i+1]-step
    return (i+1,value,ratio) if lines[i]<value<lines[i+1] else None


def grade_mesh_lines(lines, growth, max_intervals=2500):
    """Mirror gradeMeshLines: preserve fixed planes and minimum spacing."""
    out = list(map(float, lines))
    if len(out) < 3:
        return out
    floor = min(b-a for a,b in zip(out,out[1:]))
    threshold = max(growth, math.sqrt(2))
    limit = max(len(out)-1, max_intervals)
    while len(out)-1 < limit:
        candidate = _grading_candidate(out,floor,threshold)
        if candidate is None:
            break
        i,value,_ = candidate
        out.insert(i,value)
    return out


def grade_mesh_axes(axes, growth, max_cells, max_intervals=2500):
    """Grade the worst affordable transition across all three axes."""
    out = [list(map(float,axis)) for axis in axes]
    floors = [min(b-a for a,b in zip(axis,axis[1:])) for axis in out]
    threshold = max(growth,math.sqrt(2))
    candidates = [_grading_candidate(axis,floors[i],threshold) for i,axis in enumerate(out)]
    counts = [len(axis)-1 for axis in out]
    cells = math.prod(counts)
    while cells < max_cells:
        best,ratio = -1,threshold
        for i,c in enumerate(candidates):
            cost = cells//counts[i]
            if c is None or counts[i]>=max_intervals or cells+cost>max_cells:
                continue
            if c[2]>ratio*(1+1e-9):
                best,ratio = i,c[2]
        if best<0:
            break
        index,value,_ = candidates[best]
        cells += cells//counts[best]
        out[best].insert(index,value)
        counts[best]+=1
        candidates[best] = _grading_candidate(out[best],floors[best],threshold)
    return out


def optional_wire_planes(hard, candidates, regions, resolution):
    """Keep wire endpoint hints unless they create a sub-half-target interval.

    Domain, geometry bounds, ports, coax interfaces and explicit rod cuts
    always win. Never move or merge those hard features. Use the finest
    applicable spacing, rather than the global step, near a refined wire.
    """
    kept = set(map(float, hard))
    for value in sorted(set(map(float, candidates))):
        target = min([resolution] + [step for lo, hi, step in regions
                                     if lo <= value <= hi])
        if all(abs(value - other) >= target / 2 for other in kept):
            kept.add(value)
    return sorted(kept)


def rod_sections(preview):
    """World-axis cross sections of an axis-aligned cylinder."""
    a,b=preview["start"],preview["stop"]
    delta=[abs(float(y)-float(x)) for x,y in zip(a,b)]
    axis=max(range(3),key=lambda i:delta[i])
    if not delta[axis] or any(delta[i]>delta[axis]*1e-10 for i in range(3) if i!=axis):
        return []
    radius=float(preview["radius"])
    return [(i,(float(a[i])+float(b[i]))/2,radius) for i in range(3) if i!=axis]


def object_mesh_seeds(geometry, previews, max_intervals=2500, uniform=False):
    """Fixed symmetric rod cuts; use the same policy in browser mesh.js."""
    axes=[set(),set(),set()]
    for g,p in zip(geometry,previews):
        if g.get("enabled") is False:
            continue
        m=g.get("mesh")
        if m is None:
            continue
        if not isinstance(m,dict):
            raise ValueError("Object mesh must be an object")
        if m.get("enabled") is False or m.get("resolution_xyz_mm") is not None:
            continue
        cells=m.get("cells_across_radius")
        step=m.get("resolution_mm")
        if cells is None and step is None:
            continue
        if uniform:
            raise ValueError("Per-object mesh requires Feature grid mode")
        if g.get("shape",g.get("type")) not in ("cylinder","cylindrical_shell"):
            raise ValueError("Per-object mesh currently supports axis-aligned cylinders and cylindrical shells")
        sections=rod_sections(p)
        if not sections:
            raise ValueError("Per-object mesh requires a world-axis-aligned cylinder")
        if cells is not None and (isinstance(cells,bool) or not isinstance(cells,(int,float)) or not math.isfinite(cells) or cells<1 or cells!=int(cells)):
            raise ValueError("cells_across_radius must be a positive integer")
        if step is not None and (isinstance(step,bool) or not isinstance(step,(int,float)) or not math.isfinite(step) or step<=0):
            raise ValueError("Object mesh resolution_mm must be positive")
        radius=sections[0][2]
        count=radius/step if step is not None else cells
        if not math.isfinite(count) or count>max_intervals/2:
            raise ValueError("Per-object mesh axis exceeds cell budget")
        n=max(1,math.ceil(count-1e-12))
        for axis,center,radius in sections:
            axes[axis].update(center+radius*k/n for k in range(-n,n+1))
            if len(axes[axis])-1>max_intervals:
                raise ValueError("Per-object mesh axis exceeds cell budget")
    return [sorted(a) for a in axes]


def object_mesh_regions(geometry, bounds, uniform=False):
    """Independent spacing limits over each enabled object's world-space AABB.

    Each axis entry is [lo, hi, step]; null means no added constraint.
    Zero-thickness faces refine the cells immediately surrounding the plane.
    Legacy scalar/radius overrides are handled separately by object_mesh_seeds.
    """
    axes=[[],[],[]]
    for g,(lo,hi) in zip(geometry,bounds):
        m=g.get("mesh")
        if g.get("enabled") is False or not isinstance(m,dict) or m.get("enabled") is False:
            continue
        xyz=m.get("resolution_xyz_mm")
        if xyz is None:
            continue
        if not isinstance(xyz,list) or len(xyz)!=3:
            raise ValueError("Object mesh resolution_xyz_mm must contain three X/Y/Z entries")
        for i,step in enumerate(xyz):
            if step is None:
                continue
            if isinstance(step,bool) or not isinstance(step,(int,float)) or not math.isfinite(step) or step<=0:
                raise ValueError("Object mesh XYZ resolution must be positive or null")
            if uniform:
                raise ValueError("Per-object mesh requires Feature grid mode")
            a,b=float(lo[i]),float(hi[i])
            if not (math.isfinite(a) and math.isfinite(b) and a<=b):
                raise ValueError("Invalid object mesh bounds")
            if a==b:
                a,b=a-step/2,b+step/2
            axes[i].append([a,b,step])
    return axes
