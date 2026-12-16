"""Priority-based local refinement of a feature-aligned rectilinear grid.

Keep in sync with refinementSeeds in site/csxcad/js/sim/mesh.js. Return one
nonoverlapping set of fixed lines for the normal CSXCAD smoothing pass, or
None if every local spacing constraint is already satisfied.
"""
import math


def mesh_priority(value=None):
    p = 0 if value is None else value
    if (isinstance(p, bool) or not isinstance(p, (int, float))
            or not 0 <= p <= 9007199254740991 or p != int(p)):
        raise ValueError("Mesh priority must be a nonnegative safe integer")
    return int(p)


def mesh_target(regions, resolution, matches):
    """Highest priority wins; the finest target breaks ties."""
    priority, target = -1, resolution
    for lo, hi, step, *extra in regions:
        p = extra[0] if extra else 0
        if not (hi > lo and matches(lo, hi)):
            continue
        if p > priority:
            priority, target = p, min(resolution, step)
        elif p == priority:
            target = min(target, step)
    return target


def interval_target(regions, resolution, a, b):
    return mesh_target(regions, resolution, lambda lo, hi: lo < b and hi > a)


def refinement_seeds(lines, protected_lines, regions, resolution, max_intervals=2500):
    lines = [float(v) for v in lines]
    targets = []
    for a,b in zip(lines,lines[1:]):
        targets.append(interval_target(regions, resolution, a, b))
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


def grading_partition(base, hard, regions, resolution):
    base = list(map(float,base))
    targets = [interval_target(regions,resolution,a,b)
               for a,b in zip(base,base[1:])]
    return sorted(set(list(map(float,hard))+[v for i,v in enumerate(base)
                  if 0<i<len(base)-1 and targets[i]!=targets[i-1]]))


def rebuild_graded_axis(hard, regions, resolution, growth, original, limit=2500):
    """Mirror rebuildGradedAxis; preserve fixed planes and original minimum."""
    hard = sorted(set(map(float,hard)))
    lengths = [b-a for a,b in zip(hard,hard[1:])]
    n = len(lengths)
    original = list(map(float,original))
    floor = min(b-a for a,b in zip(original,original[1:]))
    if not floor>0 or any(v<floor*(1-1e-8) for v in lengths):
        return None
    targets = [interval_target(regions,resolution,a,b)
               for a,b in zip(hard,hard[1:])]
    caps = [min(v,t) for v,t in zip(lengths,targets)]
    left = [min(v,caps[i-1] if i else v) for i,v in enumerate(caps)]
    right = [min(v,caps[i+1] if i+1<n else v) for i,v in enumerate(caps)]
    def span(i):
        L,T,a,b=lengths[i],targets[i],left[i],right[i]
        if L<=min(T,a,b)*(1+1e-10):
            return [L]
        if L<2*floor*(1-1e-9):
            return [L] if L<=T*(1+1e-9) else None
        max_n=min(limit,math.floor(L/floor*(1+1e-9)))
        min_n=max(2,math.ceil(L/T*(1-1e-12)))
        if max_n<min_n or T<floor*(1-1e-9):
            return None
        # Cap the exponent before evaluating to avoid overflow for long spans.
        def ramp(v,j):
            return T if v>=T or j>=math.log(T/v)/math.log(growth) else v*growth**j
        def upper(k):
            return [max(floor,min(T,ramp(a,j),ramp(b,k-j-1))) for j in range(k)]
        # Use sequential summation, matching JS (including Python 3.12+).
        def total(u):
            s=0.0
            for v in u:
                s+=v
            return s
        if total(upper(max_n))<L*(1-1e-10):
            return None
        lo,hi=min_n,max_n
        while lo<hi:
            mid=(lo+hi)//2
            if total(upper(mid))>=L*(1-1e-10):
                hi=mid
            else:
                lo=mid+1
        u=upper(lo)
        s,base=total(u),lo*floor
        if base>L*(1+1e-10):
            return None
        fraction=min(1,max(0,(L-base)/(s-base))) if s>base else 0
        return [floor+fraction*(x-floor) for x in u]
    widths=[span(i) for i in range(n)]
    if any(w is None for w in widths):
        return None
    for _ in range(80):
        changed=False
        for i in range(n-1):
            a,b=widths[i][-1],widths[i+1][0]
            if a>b*growth*(1+1e-8):
                cap=max(floor,b*growth)
                if cap<right[i]*(1-1e-10):
                    old=right[i]
                    right[i]=cap
                    w=span(i)
                    if w is not None:
                        widths[i]=w
                        changed=True
                    else:
                        right[i]=old
            elif b>a*growth*(1+1e-8):
                cap=max(floor,a*growth)
                if cap<left[i+1]*(1-1e-10):
                    old=left[i+1]
                    left[i+1]=cap
                    w=span(i+1)
                    if w is not None:
                        widths[i+1]=w
                        changed=True
                    else:
                        left[i+1]=old
        if not changed:
            break
        if sum(map(len,widths))>limit:
            return None
    if sum(map(len,widths))>limit:
        return None
    out=[hard[0]]
    for i,w in enumerate(widths):
        v=hard[i]
        for x in w[:-1]:
            v+=x
            out.append(v)
        out.append(hard[i+1])
    k=0
    for i,w in enumerate(widths):
        for _ in w:
            step=out[k+1]-out[k]
            if step<floor*(1-1e-8) or step>targets[i]*(1+1e-8):
                return None
            k+=1
    return out


def max_adjacent_growth(axes):
    worst=1.0
    for axis in axes:
        w=[b-a for a,b in zip(axis,axis[1:])]
        for a,b in zip(w,w[1:]):
            worst=max(worst,a/b,b/a)
    return worst


def improve_graded_axes(original,partitions,resolution,growth,max_cells):
    best=grade_mesh_axes(original,growth,max_cells)
    worst=max_adjacent_growth(best)
    if worst<=max(growth,math.sqrt(2))*(1+1e-8):
        return best
    for trial in range(17):
        target=growth+trial*0.1
        if target>=worst*(1+1e-8):
            break
        candidate=[rebuild_graded_axis(p["hard"],p["regions"],resolution,target,a)
                   for a,p in zip(original,partitions)]
        if any(a is None for a in candidate) or math.prod(len(a)-1 for a in candidate)>max_cells:
            continue
        q=max_adjacent_growth(candidate)
        if q<worst*(1-1e-8):
            best,worst=candidate,q
        if q<=target*(1+1e-8):
            break
    return best


def optional_wire_planes(hard, candidates, regions, resolution):
    """Keep wire endpoint hints unless they create a sub-half-target interval.

    Domain, geometry bounds, ports, coax interfaces and explicit rod cuts
    always win. Never move or merge those hard features. Use the finest
    applicable spacing, rather than the global step, near a refined wire.
    """
    kept = set(map(float, hard))
    for value in sorted(set(map(float, candidates))):
        target = mesh_target(regions, resolution, lambda lo, hi: lo <= value <= hi)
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


def object_mesh_seeds(geometry, previews, max_intervals=2500, uniform=False, rod_info=None):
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
        priority=mesh_priority(m.get("priority"))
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
            cuts=[center+radius*k/n for k in range(-n,n+1)]
            axes[axis].update(cuts)
            if rod_info is not None:
                rod_info["regions"][axis].append([center-radius,center+radius,radius/n,priority])
                rod_info["cuts"][axis].extend((v,priority) for v in cuts)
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
        priority=mesh_priority(m.get("priority"))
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
            axes[i].append([a,b,step,priority] if priority else [a,b,step])
    return axes
