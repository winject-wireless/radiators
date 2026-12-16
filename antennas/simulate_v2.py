#!/usr/bin/env python3
"""Schema v2 JSON antenna simulation with native CSXCAD geometry and ports."""
import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import numpy as np

from v2_geometry import install_geometry, positive, vec3, world_port, world_refinement
from mesh_refinement import refinement_seeds, object_mesh_seeds, object_mesh_regions, optional_wire_planes, improve_graded_axes, grading_partition, rod_sections, mesh_priority
from v2_diagnostics import prepare as prepare_probes, install as install_probes, collect as collect_probes
from v2_validation import (EFFICIENCY_LIMIT, convergence_warnings, lossless_materials,
                           port_discretization, power_balance, run_capturing_output,
                           keep_field_data_requested, remove_field_data, solver_diagnostics, solver_log_warnings)


# EFFICIENCY_LIMIT lives in v2_validation; keep it and
# site/csxcad/js/sim/run.js (EFFICIENCY_LIMIT) in step.


def efficiency_warning(eta):
    return (f"Radiation efficiency {eta*100:.1f}% exceeds 100%, which is not physical: "
            "check NF2FF box clearance from the PML (and that no near-field plane is inside it), "
            "that the run converged, and the feed's accepted power. Realized gain is not reported.")


def mesh_statistics(mesh_lines_mm):
    """Final per-axis spacing, so a reader can see the real minimum cell."""
    out=[]
    for axis,lines in zip("xyz",mesh_lines_mm):
        steps=np.diff(np.asarray(lines,dtype=float))
        smallest=int(np.argmin(steps)) if steps.size else None
        out.append({"axis":axis,"intervals":int(steps.size),
                    "min_mm":finite(steps.min()) if steps.size else None,
                    "max_mm":finite(steps.max()) if steps.size else None,
                    "min_at_mm":[float(lines[smallest]),float(lines[smallest+1])] if steps.size else None})
    return out


def require(cond, message):
    if not cond:
        raise ValueError(message)


def finite(x):
    v=float(x)
    return v if math.isfinite(v) else None


def finite_values(values):
    return [finite(x) for x in np.asarray(values).ravel()]


def json_safe(value):
    """Convert undefined numeric results to JSON null, not JavaScript-invalid NaN."""
    if isinstance(value, dict):
        return {key: json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, (float, np.floating)):
        return finite(value)
    if isinstance(value, np.integer):
        return int(value)
    return value


def frequencies(sweeps, f0, fc):
    points=set()
    require(bool(sweeps), "At least one S11 sweep is required")
    for sweep in sweeps:
        a=float(sweep["start"])
        b=float(sweep["end"])
        step=positive(sweep["step"],"s11.step")
        require(a>0 and b>=a, "S11 start/end invalid")
        n=int(math.floor((b-a)/step+1e-8))+1
        require(n<=20001, "Single sweep exceeds 20001 points")
        for idx in range(n):
            points.add(round(a+idx*step,4))
        if not math.isclose(a+(n-1)*step,b,abs_tol=0.001):
            points.add(round(b,4))
    result=np.asarray(sorted(points))
    require(len(result)<=30000,"Too many S11 frequency points")
    require(result[0]>=f0-fc and result[-1]<=f0+fc,"S11 frequencies outside excitation band")
    return result


def lumped_kwargs(m):
    direction=m.get("direction")
    require(direction in ("x","y","z"),"Lumped element requires direction=x/y/z")
    topology=m.get("topology","series")
    require(topology in ("series","parallel"),"Lumped element topology must be series or parallel")
    caps=m.get("caps",True)
    require(isinstance(caps,bool),"Lumped element caps must be boolean")
    values={}
    for key,attr in (("resistance_ohm","R"),("inductance_h","L"),("capacitance_f","C")):
        if key in m:
            require(isinstance(m[key],(int,float)) and not isinstance(m[key],bool),f"{key} must be a positive number")
            values[attr]=positive(m[key],key)
    require(bool(values),"Lumped element requires at least one R, L or C value")
    return dict(ny="xyz".index(direction),caps=caps,LEtype=int(topology=="series"),**values)


def validate_lumped_geometry(g,m):
    require(g.get("shape",g.get("type"))=="box","Lumped elements require box geometry")
    require(not any(g.get("transform",{}).get("rotate_deg",[0,0,0])),
            "Lumped element boxes cannot be rotated; change direction and coordinates instead")
    a,b=vec3(g["start"],"lumped.start"),vec3(g["stop"],"lumped.stop")
    k="xyz".index(m["direction"])
    require(b[k]>a[k],"Lumped element box must span its selected direction")


def add_material(csx, m):
    name=m["name"]
    kind=m["type"]
    if kind=="pec":
        return csx.AddMetal(name)
    if kind=="lumped_rlc":
        return csx.AddLumpedElement(name,**lumped_kwargs(m))
    if kind=="dielectric":
        eps=positive(m["epsilon"],"dielectric.epsilon")
        require(eps>=1,"relative permittivity must be >= 1")
        kappa=float(m.get("kappa_s_per_m",0))
        require(math.isfinite(kappa) and kappa>=0,"dielectric conductivity invalid")
        return csx.AddMaterial(name,epsilon=eps,kappa=kappa)
    if kind=="conductive":
        # Bulk finite-conductivity material; mesh must resolve its skin depth.
        kappa=positive(m["conductivity_s_per_m"],"conductive conductivity")
        return csx.AddMaterial(name,epsilon=1.0,kappa=kappa)
    if kind=="conducting_sheet":
        conductivity=positive(m["conductivity_s_per_m"],"sheet conductivity")
        thickness=positive(m["thickness_m"],"sheet thickness in meters")
        return csx.AddConductingSheet(name,conductivity=conductivity,thickness=thickness)
    raise ValueError(f"Unsupported material type {kind!r}")


def coax_port_spec(s):
    a,b=vec3(s["start"],"coax.start"),vec3(s["stop"],"coax.stop")
    direction=s.get("propagation_direction")
    require(direction in ("x","y","z"),"Coax propagation direction must be x/y/z")
    axis="xyz".index(direction)
    length=abs(float(b[axis]-a[axis]))
    sign=float(np.sign(b[axis]-a[axis]))
    require(length>0 and all(a[i]==b[i] for i in range(3) if i!=axis),
            "Coax endpoints must lie on its propagation axis and have nonzero length")
    ri,ro,rs=(positive(s[k],"coax."+k) for k in ("inner_radius","outer_inner_radius","outer_radius"))
    require(ri<ro<rs,"Coax radii must satisfy 0 < inner < outer_inner < outer")
    feed=float(s.get("feed_shift_mm",0))
    measurement=float(s.get("measurement_shift_mm",length/2))
    require(0<=feed<length,"Coax feed shift must be in [0, length)")
    require(0<measurement<length,"Coax measurement shift must be strictly inside the line")
    require(not s.get("excite",s.get("enabled",False)) or measurement>feed,
            "Coax measurement plane must follow the excitation plane")
    step=positive(s.get("radial_mesh_mm",min(ri,ro-ri,rs-ro)/3),"coax.radial_mesh_mm")
    extent=np.full(3,rs)
    extent[axis]=0
    return dict(a=a,b=b,axis=axis,length=length,ri=ri,ro=ro,rs=rs,feed=feed,measurement=measurement,
                step=step,lo=np.minimum(a,b)-extent,hi=np.maximum(a,b)+extent,
                feed_position=float(a[axis])+sign*feed,measurement_position=float(a[axis])+sign*measurement)


def add_port(fdtd, props, material_defs, s):
    pid=int(s.get("id",s.get("port_number",1)))
    require(pid>=1,"Port ID must be >= 1")
    kind=s["type"]
    a=vec3(s["start"],"port.start").tolist()
    b=vec3(s["stop"],"port.stop").tolist()
    drive=1.0 if s.get("excite",False) else 0.0
    priority=int(s.get("priority",5))
    if kind in ("lumped","lumped_port"):
        direction=s.get("direction",s.get("excitation_direction"))
        require(direction in ("x","y","z"),"Lumped port requires direction=x/y/z")
        r=positive(s.get("impedance_ohm",50),"port impedance")
        return fdtd.AddLumpedPort(pid,r,a,b,direction,drive,priority=priority)
    if kind=="msl":
        name=s["metal_material"]
        require(material_defs[name]["type"]=="pec","MSLPort metal_material must be PEC")
        propagation=s["propagation_direction"]
        direction=s["excitation_direction"]
        require(propagation in "xyz" and direction in "xyz" and propagation!=direction,
                "MSL port propagation/excitation axes invalid")
        return fdtd.AddMSLPort(pid,props[name],a,b,propagation,direction,drive,priority=priority)
    if kind=="coaxial":
        name=s["metal_material"]
        require(material_defs[name]["type"]=="pec","CoaxialPort metal_material must be PEC")
        dielectric=s.get("dielectric_material")
        if dielectric:
            require(material_defs[dielectric]["type"]=="dielectric","Coax dielectric must be a dielectric material")
        c=coax_port_spec(s)
        return fdtd.AddCoaxialPort(pid,props[name],props.get(dielectric),a,b,s["propagation_direction"],
                                   c["ri"],c["ro"],c["rs"],drive,priority=priority,
                                   FeedShift=c["feed"],MeasPlaneShift=c["measurement"])
    raise ValueError(f"Unsupported port type {kind!r}")


def setup_mesh(mesh, cfg, geometry_bounds, source_bounds, geometry_previews, port_definitions, domain_start, domain_stop):
    mesh_cfg=cfg["mesh"]
    resolution=positive(mesh_cfg.get("resolution_mm",mesh_cfg.get("max_cell_mm",5)),"mesh max_cell_mm")
    growth=float(mesh_cfg.get("growth_ratio",1.4))
    require(1.01<=growth<=2,"mesh.growth_ratio must be 1.01..2")
    active_geometry=[g for g in cfg["geometry"] if g.get("enabled") is not False]
    rod_info={"regions":[[],[],[]],"cuts":[[],[],[]]}
    priorities=[mesh_priority(g["mesh"].get("priority")) for g in active_geometry
                if isinstance(g.get("mesh"),dict) and g["mesh"].get("enabled") is not False]
    priorities.extend(mesh_priority(r.get("priority")) for r in mesh_cfg.get("refinements",[])
                      if r.get("enabled") is not False)
    priority_active=any(priorities)
    fixed=object_mesh_seeds(active_geometry,geometry_previews,
                            min(2500,int(mesh_cfg.get("max_cells",5000000))),
                            mesh_cfg.get("grid_mode","feature")=="uniform",
                            rod_info if priority_active else None)
    object_regions=object_mesh_regions(active_geometry,geometry_bounds,mesh_cfg.get("grid_mode","feature")=="uniform")
    if mesh_cfg.get("grid_mode", "feature") == "uniform":
        # A rectilinear grid aligned to constant spacing avoids near-coincident
        # geometry extrema turning the Courant timestep into femtoseconds.
        # Use this mode for long arrays of rods and curved thin-wire feeds.
        step=positive(mesh_cfg.get("uniform_step_mm",resolution),"mesh.uniform_step_mm")
        counts=[]
        for i,axis in enumerate("xyz"):
            n=max(1,int(math.ceil(float(domain_stop[i]-domain_start[i])/step)))
            require(n<=2500, f"Uniform grid {axis}: too many intervals ({n})")
            mesh.AddLine(axis,np.linspace(domain_start[i],domain_stop[i],n+1).tolist())
            counts.append(n)
        cells=math.prod(counts)
        require(cells<=int(mesh_cfg.get("max_cells",5000000)),
                f"Uniform mesh exceeds cell budget: {cells}")
        return counts,cells
    require(mesh_cfg.get("grid_mode","feature") == "feature",
            "mesh.grid_mode must be 'feature' or 'uniform'")
    for i,axis in enumerate("xyz"):
        mesh.AddLine(axis,[float(domain_start[i]),float(domain_stop[i])])
    for lo,hi in geometry_bounds+source_bounds:
        for i,axis in enumerate("xyz"):
            # Surface positions and bounds are required to keep narrow gaps from
            # being lost when the global mesh is smoothed.
            for value in (lo[i],hi[i]):
                if domain_start[i]<value<domain_stop[i]:
                    mesh.AddLine(axis,float(value))

    # Keep cylinder centers, end planes and shell inner interfaces explicit.
    def add_point_planes(point):
        for i,axis in enumerate("xyz"):
            value=float(point[i])
            if domain_start[i]<value<domain_stop[i]:
                mesh.AddLine(axis,value)
    wire_planes=[[],[],[]]
    for preview in geometry_previews:
        if "start" in preview:
            add_point_planes(preview["start"])
            add_point_planes(preview["stop"])
            if preview.get("thickness",0)>0:
                for i,center,r in rod_sections(preview):
                    inner=r-preview["thickness"]/2
                    for value in (center-inner,center+inner):
                        if domain_start[i]<value<domain_stop[i]:
                            mesh.AddLine("xyz"[i],float(value))
        elif "center" in preview:
            add_point_planes(preview["center"])
        elif "points" in preview:
            points=preview["points"]
            # Wire centerline endpoints are hints, not material interfaces.
            # Defer until hard features and local spacing targets are known.
            for point in (points[0],points[-1]):
                for i in range(3):
                    value=float(point[i])
                    if domain_start[i]<value<domain_stop[i]:
                        wire_planes[i].append(value)
    for port in port_definitions:
        add_point_planes(port["start"])
        add_point_planes(port["stop"])

    for port in port_definitions:
        if port["type"]!="coaxial":
            continue
        c=coax_port_spec(port)
        for i,axis in enumerate("xyz"):
            if i==c["axis"]:
                for x in (c["feed_position"],c["measurement_position"]):
                    if domain_start[i]<x<domain_stop[i]:
                        mesh.AddLine(axis,x)
                object_regions[i].append((c["lo"][i],c["hi"][i],min(resolution,c["length"]/8)))
            else:
                for r in (c["ri"],c["ro"],c["rs"]):
                    for x in (c["a"][i]-r,c["a"][i]+r):
                        if domain_start[i]<x<domain_stop[i]:
                            mesh.AddLine(axis,float(x))
                object_regions[i].append((c["lo"][i],c["hi"][i],c["step"]))

    regions=[]
    def add_region(lo,hi,step,priority=0):
        step=positive(step,"mesh refinement resolution_mm")
        if step<resolution or priority>0:
            regions.append((lo,hi,step,priority))
    local_step=mesh_cfg.get("local_min_cell_mm")
    if local_step is not None:
        step=positive(local_step,"mesh.local_min_cell_mm")
        for lo,hi in geometry_bounds+source_bounds:
            if np.max(hi-lo)<=float(mesh_cfg.get("auto_refine_max_span_mm",40)):
                add_region(lo,hi,step)

    for local in mesh_cfg.get("refinements",[]):
        if local.get("enabled") is False:
            continue
        region=world_refinement(local)
        a=vec3(region["start"],"mesh region start")
        b=vec3(region["stop"],"mesh region stop")
        require(np.all(b>a),"mesh refinement stop <= start")
        add_region(a,b,region["resolution_mm"],mesh_priority(region.get("priority")))

    if not priority_active:
        for i,axis in enumerate("xyz"):
            for line in fixed[i]:
                if domain_start[i]<line<domain_stop[i]:
                    mesh.AddLine(axis,line)
    boundary = cfg["domain"].get("boundary", ["PML_8"] * 6)
    bounds = geometry_bounds + source_bounds
    partitions=[]
    for i, axis in enumerate("xyz"):
        axis_regions=[(lo[i],hi[i],step,p) for lo,hi,step,p in regions]+object_regions[i]+rod_info["regions"][i]
        if priority_active:
            for v,p in rod_info["cuts"][i]:
                if domain_start[i]<v<domain_stop[i] and not any(
                    (r[3] if len(r)>3 else 0)>p and r[1]>r[0] and r[0]<=v<=r[1]
                    for r in axis_regions):
                    mesh.AddLine(axis,v)
        seeds = optional_wire_planes(mesh.GetLines(axis),wire_planes[i],axis_regions,resolution)
        mesh.SetLines(axis,seeds)
        mesh.SmoothMeshLines(axis, resolution, growth)
        lines = mesh.GetLines(axis)
        added = False
        for side in (0, 1):
            bc = boundary[2*i + side]
            offset = int(bc[4:]) + 1 if bc.startswith("PML_") else 2 if bc == "MUR" else 0
            if not offset:
                continue
            edge = max(b[1][i] for b in bounds) if side else min(b[0][i] for b in bounds)
            def outside(v):
                return v > edge if side else v < edge
            if sum(bool(outside(v)) for v in lines) > offset:
                continue
            wall = domain_stop[i] if side else domain_start[i]
            require(wall != edge, f"NF2FF needs clearance on {axis}{'+' if side else '-'}. Extend the domain beyond the geometry and ports.")
            require(offset + 1 <= int(mesh_cfg.get("max_cells", 5000000)), "NF2FF boundary exceeds mesh cell budget")
            margin = sorted([v for v in seeds if outside(v)] + [edge])
            spans = np.diff(margin)
            parts = np.ones(len(spans), dtype=int)
            for _ in range(len(spans), offset + 1):
                parts[np.argmax(spans / parts)] += 1
            for k, n in enumerate(parts):
                if n > 1:
                    seeds.extend(np.linspace(margin[k], margin[k + 1], n + 1)[1:-1])
                    added = True
        if added:
            mesh.SetLines(axis, sorted(seeds))
            mesh.SmoothMeshLines(axis, resolution, growth)
        base_lines=list(mesh.GetLines(axis))
        def boundary_offset(bc):
            return int(bc[4:])+1 if bc.startswith("PML_") else 2 if bc=="MUR" else 0
        low,high=boundary_offset(boundary[2*i]),boundary_offset(boundary[2*i+1])
        hard=seeds+base_lines[:low+1]+base_lines[-high-1:]
        partitions.append({"hard":grading_partition(base_lines,hard,axis_regions,resolution),"regions":axis_regions})
        if axis_regions:
            limit=min(2500,int(mesh_cfg.get("max_cells",5000000)))
            refined=refinement_seeds(base_lines,hard,
                       axis_regions,resolution,limit)
            if refined is not None:
                mesh.SetLines(axis,refined)
                mesh.SmoothMeshLines(axis,resolution,growth)
                require(len(mesh.GetLines(axis))-1<=max(len(base_lines)-1,limit),
                        "Refined mesh axis exceeds cell budget")
    max_cells=int(mesh_cfg.get("max_cells",5000000))
    graded=improve_graded_axes([mesh.GetLines(axis) for axis in "xyz"],partitions,resolution,growth,max_cells)
    for axis,lines in zip("xyz",graded):
        mesh.SetLines(axis,lines)
    counts=[len(mesh.GetLines(axis))-1 for axis in "xyz"]
    cells=math.prod(counts)
    require(cells<=max_cells,f"Mesh exceeds cell budget: {cells} > {max_cells}")
    return counts,cells


def output_data(config, resultdir, keep_field_data=None):
    """Run one simulation and write result.json and pattern_*Hz.json into `resultdir`.

    The solver's field dumps (`resultdir/fdtd`, hundreds of MB) only feed the
    post-processing, so they are deleted when this returns or fails, unless
    `keep_field_data` (--keep-field-data / RADIATORS_KEEP_FIELD_DATA=1) is set.
    """
    resultdir=Path(resultdir)
    started=[]   # set once this call is about to run the solver and own resultdir/fdtd
    ok=False
    try:
        result=_output_data(config,resultdir,started)
        ok=True
        return result
    finally:
        # A setup error before the solver starts must not delete an earlier run's kept dumps.
        if started:
            try:
                finish_field_data(resultdir/"fdtd",keep_field_data,ok)
            except Exception as exc:   # never replace the real error with a cleanup error
                print("WARNING: could not clean up solver field data:",exc,flush=True)


def finish_field_data(fdtd_path,keep_field_data=None,ok=True):
    if keep_field_data_requested(keep_field_data):
        if fdtd_path.exists():
            print("Kept solver field data in",fdtd_path,flush=True)
        return
    freed=remove_field_data(fdtd_path)
    if freed is None:
        return   # fdtd was never created, or is a symlink (never followed)
    if fdtd_path.exists():
        print(f"WARNING: could not remove all solver field data in {fdtd_path} (freed {freed/1e6:.1f} MB)",flush=True)
    elif ok:
        print(f"Removed solver field data ({freed/1e6:.1f} MB); the results are in result.json and pattern_*Hz.json",flush=True)
    else:
        print(f"Removed solver field data ({freed/1e6:.1f} MB) of the failed run; use --keep-field-data to keep it for inspection",flush=True)


def _output_data(config, resultdir, started=None):
    from CSXCAD import ContinuousStructure
    from openEMS import openEMS

    require(config.get("schema_version")==2,"simulate_v2 requires schema_version=2")
    require(config.get("units")=="mm","v2 supports millimetres only")
    excitation=config["excitation"]
    f0=positive(excitation["center_hz"],"excitation.center_hz")
    fc=positive(excitation["bandwidth_hz"],"excitation.bandwidth_hz")
    require(f0>fc,"Excitation bandwidth must be < center frequency")
    outputcfg=config.get("outputs",{})
    sweep=outputcfg.get("s11",config.get("s11"))
    freq=frequencies(sweep,f0,fc)
    patterns=outputcfg.get("radiation_frequencies_hz",config.get("radiation_pattern_frequencies_hz",[]))
    require(0<len(patterns)<=12,"Must request 1..12 far-field frequencies")
    patterns=[float(f) for f in patterns]
    require(all(f0-fc<=f<=f0+fc for f in patterns),"Far-field frequencies outside excitation bandwidth")

    domain=config["domain"]
    dstart=vec3(domain["start"],"domain.start")
    dstop=vec3(domain["stop"],"domain.stop")
    require(np.all(dstop>dstart),"Invalid simulation domain")
    boundary=domain.get("boundary",["PML_8"]*6)
    require(len(boundary)==6,"Require six boundary conditions")
    solver=config.get("solver",{})
    fdtd=openEMS(NrTS=int(solver.get("max_timesteps",20000)),
                 EndCriteria=float(solver.get("end_criteria",1e-4)))
    fdtd.SetGaussExcite(f0,fc)
    fdtd.SetBoundaryCond(boundary)
    csx=ContinuousStructure()
    fdtd.SetCSX(csx)
    mesh=csx.GetGrid()
    mesh.SetDeltaUnit(1e-3)

    props={}
    material_defs={}
    for m in config["materials"]:
        name=m["name"]
        require(name not in props,f"Duplicate material {name}")
        props[name]=add_material(csx,m)
        material_defs[name]=m
    lossless=lossless_materials(config)
    geometry = [g for g in config["geometry"] if g.get("enabled") is not False]
    require(bool(geometry),"At least one enabled geometry object required")
    geometry_bounds=[]
    previews=[]
    for g in geometry:
        mat=g["material"]
        require(mat in props,f"Undefined material {mat}")
        if material_defs[mat]["type"]=="lumped_rlc":
            validate_lumped_geometry(g,material_defs[mat])
        if material_defs[mat]["type"]=="conducting_sheet":
            require(g.get("shape",g.get("type"))=="box",
                    "Conducting sheets require 2D box geometry")
            require(sum(float(a)==float(b) for a,b in zip(g["start"],g["stop"]))==1,
                    "Conducting sheet must have exactly one zero-thickness dimension")
        lo,hi,preview=install_geometry(props[mat],g)
        require(np.all(lo>=dstart) and np.all(hi<=dstop),
                f"Geometry {g.get('name',g.get('shape'))} must fit inside domain including thickness")
        previews.append(preview)
        geometry_bounds.append((lo,hi))

    configured_ports=[world_port(p) for p in config.get("ports",config.get("sources",[]))]
    require(bool(configured_ports),"At least one port is required")
    active=[p for p in configured_ports if p.get("excite",p.get("enabled",False))]
    require(len(active)==1,"Exactly one port must be excited in each FDTD run")
    require(len({int(p.get("id",p.get("port_number",1))) for p in configured_ports})==len(configured_ports),
            "Port IDs must be unique")
    port_bounds=[]
    for s in configured_ports:
        a=vec3(s["start"],"port.start")
        b=vec3(s["stop"],"port.stop")
        if s["type"]=="coaxial":
            c=coax_port_spec(s)
            lo,hi=c["lo"],c["hi"]
        else:
            lo,hi=np.minimum(a,b),np.maximum(a,b)
        require(np.all(lo>=dstart) and np.all(hi<=dstop),"Port must fit within domain")
        port_bounds.append((lo,hi))

    diagnostic_objects=prepare_probes(config,dstart,dstop)
    counts,cells=setup_mesh(mesh,config,geometry_bounds,port_bounds,previews,configured_ports,dstart,dstop)
    mesh_lines_mm=[list(map(float,mesh.GetLines(axis))) for axis in "xyz"]
    for s in configured_ports:
        if s["type"]!="coaxial":
            continue
        c=coax_port_spec(s)
        lines=np.array(mesh_lines_mm[c["axis"]])
        idx=int(np.argmin(np.abs(lines-c["measurement_position"])))
        require(0<idx<len(lines)-1 and lines[idx-1]>=c["lo"][c["axis"]]-1e-9
                and lines[idx+1]<=c["hi"][c["axis"]]+1e-9,
                "Coax measurement needs three axial mesh lines inside the cable; refine the mesh or move the plane")
        feed_idx=int(np.argmin(np.abs(lines-c["feed_position"])))
        if s.get("excite",s.get("enabled",False)):
            require((idx-feed_idx)*(1 if c["b"][c["axis"]]>c["a"][c["axis"]] else -1)>0,
                    "Coax feed and measurement planes coincide on the mesh; refine axial cells")
    for g,(lo,hi) in zip(geometry,geometry_bounds):
        m=material_defs[g["material"]]
        if m["type"]!="lumped_rlc":
            continue
        k="xyz".index(m["direction"])
        lines=mesh_lines_mm[k]
        require(min(lines,key=lambda x:abs(x-lo[k]))!=min(lines,key=lambda x:abs(x-hi[k])),
                f"Lumped element {g.get('name',g['material'])} collapses on the mesh; refine its terminals")

    # Audit every feed against the final grid while the structure still holds
    # geometry alone, so a conductor found inside a port box is real geometry.
    def material_at(point):
        found=csx.GetPropertyByCoordPriority(point)
        return found.GetName() if found is not None else None
    driven=active[0]
    driven_id=int(driven.get("id",driven.get("port_number",1)))
    port_records=[]
    solver_warnings=[]
    for s in configured_ports:
        record,messages=port_discretization(mesh_lines_mm,s,f0,occupied=material_at)
        record["excited"]=s is driven
        record["messages"]=[{"level":level,"message":text} for level,text in messages]
        port_records.append(record)
        for level,text in messages:
            print(level.upper()+":",text)
            if level!="note" and text not in solver_warnings:
                solver_warnings.append(text)

    install_probes(csx,diagnostic_objects)
    ports={int(s.get("id",s.get("port_number",1))):add_port(fdtd,props,material_defs,s)
           for s in configured_ports}
    nf2ff=fdtd.CreateNF2FFBox()
    # The near-field box must enclose the whole structure: a plane cutting
    # through geometry or a feed makes its surface integral, and so the
    # radiated power and every efficiency derived from it, meaningless.
    # Mirrors the same check in site/csxcad/js/sim/model.js.
    def wall_offset(bc):
        return int(bc[4:])+1 if bc.startswith("PML_") else 2 if bc=="MUR" else 0
    for i,axis in enumerate("xyz"):
        low,high=wall_offset(boundary[2*i]),wall_offset(boundary[2*i+1])
        for lo,hi in geometry_bounds+port_bounds:
            require((not low) or nf2ff.start[i]<lo[i],
                    f"NF2FF box intersects geometry or a port on {axis}-. "
                    "Increase the domain or reduce the mesh step.")
            require((not high) or nf2ff.stop[i]>hi[i],
                    f"NF2FF box intersects geometry or a port on {axis}+. "
                    "Increase the domain or reduce the mesh step.")
    counts=[len(a)-1 for a in mesh_lines_mm]
    cells=math.prod(counts)
    resultdir.mkdir(parents=True,exist_ok=True)
    fdtd_path=resultdir/"fdtd"
    csx.Write2XML(str(resultdir/"geometry.xml"))
    remote_threads=os.environ.get("RADIATORS_OPENEMS_THREADS")
    run_options={"numThreads": int(remote_threads)} if remote_threads else {}
    # The runner picks the GPU of a job; the engine itself comes from OPENEMS_ENGINE.
    gpu_device=os.environ.get("RADIATORS_OPENEMS_GPU_DEVICE")
    if gpu_device is not None:
        run_options["gpu_device"]=int(gpu_device)
    if started is not None:
        started.append(True)
    if config.get("pec_preview") is True:
        # Use the same native geometry, ports, mesh and backend as a real case.
        # Setup-only deliberately returns before time stepping.
        _,log_lines=run_capturing_output(
            lambda: fdtd.Run(str(fdtd_path),cleanup=True,verbose=1,setup_only=True,
                             debug_PEC=True,**run_options))
        dump=fdtd_path/"PEC_dump.vtp"
        require(dump.is_file() and 0<dump.stat().st_size<=128*1024**2,
                "Native PEC dump missing, empty, or above 128 MiB")
        import shutil
        shutil.copyfile(dump,resultdir/"PEC_dump.vtp")
        result={"pec_preview":True,"mesh_cells":counts,"mesh_total_cells":cells,
                "mesh_lines_mm":mesh_lines_mm}
        (resultdir/"result.json").write_text(json.dumps(result,allow_nan=False))
        return result
    _,log_lines=run_capturing_output(
        lambda: fdtd.Run(str(fdtd_path),cleanup=True,verbose=1,**run_options))
    solver=solver_diagnostics(log_lines)
    native_warnings,fatal=solver_log_warnings(log_lines,driven_id)
    for message in native_warnings:
        if message not in solver_warnings:
            solver_warnings.append(message)
    for message in convergence_warnings(solver):
        if message not in solver_warnings:
            solver_warnings.append(message)
            print("WARNING:",message)
    require(fatal is None,fatal or "")

    current=ports[driven_id]
    current.CalcPort(str(fdtd_path),freq)
    gamma=np.asarray(current.uf_ref)/np.asarray(current.uf_inc)
    mag=np.abs(gamma)
    vswr=np.where(mag<1,(1+mag)/np.maximum(1-mag,1e-15),np.inf)
    impedance=np.asarray(current.uf_tot)/np.asarray(current.if_tot)
    result={
        "schema_version":2,
        "name":config["name"],
        "description":config.get("description",""),
        "generated_at_utc":datetime.now(timezone.utc).isoformat(),
        "input_config":config,
        "geometry_preview":previews,
        "mesh_cells":counts,
        "mesh_total_cells":cells,
        "mesh_lines_mm":mesh_lines_mm,
        "mesh_algorithm":"priority-refinement-v2",
        "port_name":driven.get("name",f"port-{driven_id}"),
        "port_id":driven_id,
        "s11":{
            "frequency_hz":freq.tolist(),
            "real":finite_values(gamma.real),
            "imag":finite_values(gamma.imag),
            "logmag_db":finite_values(20*np.log10(np.maximum(mag,1e-16))),
            "phase_deg":finite_values(np.rad2deg(np.angle(gamma))),
            "vswr":finite_values(vswr)
        },
        "impedance":{
            "frequency_hz":freq.tolist(),
            "real_ohm":finite_values(impedance.real),
            "imag_ohm":finite_values(impedance.imag)
        },
        "patterns":[],
        "diagnostics":{
            "solver":solver,
            "mesh":mesh_statistics(mesh_lines_mm),
            "ports":port_records,
            "lossless_model":lossless,
        },
        "solver_warnings":solver_warnings,
    }
    angular=config.get("radiation_pattern_grid",outputcfg.get("radiation_grid",{}))
    tstep=positive(angular.get("theta_step_deg",10),"theta_step_deg")
    pstep=positive(angular.get("phi_step_deg",10),"phi_step_deg")
    require(tstep<=30 and pstep<=30,"Angular steps must be <=30 deg")
    theta=np.linspace(0,180,round(180/tstep)+1)
    phi=np.linspace(0,360,round(360/pstep),endpoint=False)
    require(theta.size*phi.size<=30000,"Radiation grid too large")
    include_pol=bool(outputcfg.get("include_polarization",False))
    include_realized=bool(outputcfg.get("include_realized_gain",False))
    include_impedance=bool(outputcfg.get("include_impedance",True))
    if not include_impedance:
        result.pop("impedance")
    for f in patterns:
        filename=f"nf2ff_{int(f)}.h5"
        ff=nf2ff.CalcNF2FF(str(fdtd_path),f,theta,phi,
                          outfile=filename,read_cached=False,verbose=True)
        field=np.asarray(ff.E_norm[0],dtype=float).reshape((len(theta),len(phi)))
        radiated_power=finite(ff.Prad[0])
        raw_dmax=finite(ff.Dmax[0])
        valid_radiation=bool(
            radiated_power is not None and radiated_power>0 and
            raw_dmax is not None and raw_dmax>0 and
            np.isfinite(field).all() and np.max(field)>0
        )
        if valid_radiation:
            dmax=float(10*np.log10(raw_dmax))
            dbi=dmax+20*np.log10(np.maximum(field/float(field.max()),1e-16))
        else:
            dmax=None
            # An undefined physical radiation pattern is not a 0 dBi pattern.
            dbi=np.full(field.shape,np.nan)
            print("WARNING: no valid radiation at",f,"Hz: zero Prad or undefined field/directivity")
        current.CalcPort(str(fdtd_path),np.asarray([f]))
        accepted=float(np.asarray(current.P_acc).ravel()[0])
        eta=finite(float(ff.Prad[0])/accepted) if accepted>0 else None
        reflection=complex(np.asarray(current.uf_ref).ravel()[0]/
                           np.asarray(current.uf_inc).ravel()[0])
        mismatch=max(0,1-abs(reflection)**2)
        # P_rad > P_accepted is not physical: NF2FF box too close to the PML (or
        # near-field planes inside it), a run that did not converge, or an
        # accepted power near zero from a bad feed. Realized gain would carry
        # the same inflation, so it is withheld. Mirrors js/sim/run.js.
        efficiency_valid=None if eta is None else bool(eta<=EFFICIENCY_LIMIT)
        gain_factor=eta*mismatch if eta is not None and efficiency_valid else None
        if efficiency_valid is False:
            print("WARNING:",efficiency_warning(eta),"at",f,"Hz")
        # A lossless model that radiates less than it accepts is just as wrong as
        # one that radiates more; report it instead of trusting the efficiency.
        balance,balance_warning=power_balance(accepted,radiated_power,lossless)
        if balance_warning and efficiency_valid is not False:
            print("WARNING:",balance_warning,"at",f,"Hz")
            if balance_warning not in solver_warnings:
                solver_warnings.append(balance_warning)
        record={
            "frequency_hz":f,
            "theta_deg":theta.tolist(),
            "phi_deg":phi.tolist(),
            "directivity_dbi":dbi.tolist(),
            "max_directivity_dbi":dmax,
            "radiated_power_w":radiated_power,
            "radiation_valid":valid_radiation,
            "radiation_warning":(efficiency_warning(eta) if efficiency_valid is False else balance_warning) if valid_radiation else
                "Far-field unavailable: zero radiated power or undefined directivity. Check feed, mesh, and NF2FF boundaries.",
            "radiation_efficiency":eta,
            "efficiency_valid":efficiency_valid,
            "mismatch_efficiency":finite(mismatch),
            "power_balance":balance,
            "accepted_power_w":finite(accepted),
            "unit":"dBi"
        }
        if include_realized:
            record["realized_gain_dbi"]=(dbi+10*np.log10(max(gain_factor,1e-30))).tolist() if valid_radiation and gain_factor is not None else None
        if include_pol:
            for key in ("E_theta","E_phi"):
                val=np.asarray(getattr(ff,key)[0]).reshape((len(theta),len(phi)))
                record[key+"_real"]=val.real.tolist()
                record[key+"_imag"]=val.imag.tolist()
        pattern_file=f"pattern_{int(f)}Hz.json"
        (resultdir/pattern_file).write_text(json.dumps(json_safe(record),allow_nan=False))
        result["patterns"].append({
            "frequency_hz":f,
            "file":pattern_file,
            "max_directivity_dbi":record["max_directivity_dbi"],
            "radiation_efficiency":eta,
            "efficiency_valid":efficiency_valid,
            "power_balance_valid":balance["valid"],
            "max_realized_gain_dbi":finite(dmax+10*np.log10(max(gain_factor,1e-30)))
                if valid_radiation and gain_factor is not None and include_realized else None
        })
    if diagnostic_objects:
        result["diagnostic_probes"] = collect_probes(fdtd_path, diagnostic_objects)
        for probe in result["diagnostic_probes"]:
            if probe.get("warning"):
                print("WARNING: diagnostic",probe["name"],probe["warning"])
    (resultdir/"result.json").write_text(json.dumps(json_safe(result),indent=2,allow_nan=False))
    print("Simulation result:",resultdir/"result.json")


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("config",type=Path)
    p.add_argument("--output",type=Path,required=True)
    p.add_argument("--keep-field-data",action="store_true",
                   help="Keep the solver's field dumps (OUTPUT/fdtd, hundreds of MB) after post-processing")
    args=p.parse_args()
    output_data(json.loads(args.config.read_text()),args.output.resolve(),keep_field_data=True if args.keep_field_data else None)


if __name__=="__main__":
    main()
