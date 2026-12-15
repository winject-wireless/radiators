// three.js viewport: Z-up CAD view with orbit/pan/zoom (mouse + touch),
// tap-to-select, view presets, domain box, ports and mesh refinements.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { tessellate, transformer, intersectionMesh, modelIntersections, coaxPortSpec, worldPort, worldRefinement, materialOpacity, concentricWireInterior } from "./geometry.js";
import { planeSegments, quadGridCoordinates } from "./sim/radiation.js";
import { cameraClipPlan } from "./camera-clip.js";
import { sectionFrame, sectionContours, hatchedSectionMaterial, pecCellSection } from "./section-cut.js";
import { CadPriorityCache, initCadCSG } from "./cad-priority.js";
export { initCadCSG };

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

// Base material colors for the CAD cel-shaded view.
const MATERIAL_COLORS = { pec: 0xd8a368, conductive: 0xc9825f, conducting_sheet: 0xe0a070, dielectric: 0x3fa882, lumped_rlc: 0x896acb };
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function hashHue(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}
export function materialColor(m) {
  if(/^#[0-9a-f]{6}$/i.test(m?.editor_color??""))return new THREE.Color(m.editor_color);
  const base = new THREE.Color(MATERIAL_COLORS[m?.type] ?? 0x8aa0b8);
  const hsl = {}; base.getHSL(hsl);
  // Offset hue slightly per material name so two metals are distinguishable.
  const shift = ((hashHue(m?.name ?? "") % 9) - 4) * 0.012;
  return new THREE.Color().setHSL((hsl.h + shift + 1) % 1, hsl.s, hsl.l);
}

// Lumped ports are solver boxes: zero transverse extent is a valid line or
// plane. Draw the actual bounds and orient the arrow along the excitation
// axis, rather than the diagonal between opposite corners.
export function buildLumpedPortOverlay(p, color) {
  const a = new THREE.Vector3(...p.start), b = new THREE.Vector3(...p.stop);
  const lo = a.clone().min(b), hi = a.clone().max(b);
  const size = hi.clone().sub(lo), center = lo.clone().add(hi).multiplyScalar(0.5);
  const dims = size.toArray(), active = dims.map((v, i) => v > 0 ? i : -1).filter(i => i >= 0);
  const group = new THREE.Group();
  const axis = "xyz".indexOf(p.direction ?? p.excitation_direction ?? "z");
  if (active.length >= 2) {
    let geo;
    if (active.length === 3) {
      geo = new THREE.BoxGeometry(...dims);
    } else {
      // An exact zero-thickness quad, with no invented third dimension.
      const [u, v] = active, vertices = [];
      for (const [su, sv] of [[-1,-1],[1,-1],[1,1],[-1,1]]) {
        const pt = [0,0,0]; pt[u] = su*dims[u]/2; pt[v] = sv*dims[v]/2;
        vertices.push(...pt);
      }
      geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
      geo.setIndex([0,1,2,0,2,3]);
    }
    const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide
    }));
    fill.name = "lumped-port-region";
    fill.position.copy(center);
    group.add(fill);
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(geo),
      new THREE.LineBasicMaterial({color, transparent:true, opacity:0.9}));
    outline.name = "lumped-port-outline";
    outline.position.copy(center);
    group.add(outline);
  } else if (active.length === 1) {
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a,b]),
      new THREE.LineBasicMaterial({color, depthTest:true, depthWrite:true}));
    line.name = "lumped-port-line";
    line.renderOrder = 5;
    group.add(line);
  }
  // Feed lines and arrows are opaque world-space geometry, not HUD markers.
  // Write depth before the native PEC surface/grid passes so only genuinely
  // closer conductors can cover them, regardless of renderOrder.
  if (axis >= 0 && dims[axis] > 0) {
    const start = center.clone().setComponent(axis, a.getComponent(axis));
    const stop = center.clone().setComponent(axis, b.getComponent(axis));
    const direction = stop.clone().sub(start).normalize(), len = dims[axis];
    if (active.length >= 2) {
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([start,stop]),
        new THREE.LineBasicMaterial({color, depthTest:true, depthWrite:true}));
      line.name = "lumped-port-axis";
      line.renderOrder = 5;
      group.add(line);
    }
    const cone = new THREE.Mesh(new THREE.ConeGeometry(len*0.18, len*0.4, 12),
      new THREE.MeshBasicMaterial({color, depthTest:true, depthWrite:true}));
    cone.name = "lumped-port-arrow";
    cone.renderOrder = 5;
    cone.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0), direction);
    cone.position.copy(start.lerp(stop,0.6));
    group.add(cone);
  }
  return group;
}

// Port-generated physical solids join the CAD-only priority resolver.
// Air without a material is not a physical dielectric primitive.
export function coaxCADParts(p){
  const c=coaxPortSpec(p),priority=Math.trunc(Number(p.priority??5));
  const base={start:c.a,stop:c.b,priority,material:p.metal_material};
  return [
    { ...base,name:"coax-center",shape:"cylinder",radius:c.ri },
    { ...base,name:"coax-shield",shape:"cylindrical_shell",radius:(c.ro+c.rs)/2,thickness:c.rs-c.ro },
    { ...base,name:"coax-dielectric",shape:"cylindrical_shell",radius:(c.ri+c.ro)/2,thickness:c.ro-c.ri,
      material:p.dielectric_material,priority:priority-1 }
  ];
}

export function buildCoaxPortOverlay(p,color,{parts,resolvedCAD,materials}={}){
  const group=new THREE.Group();
  let c;try{c=coaxPortSpec(p);parts??=coaxCADParts(p);}catch{return group;}
  const primitive=(part,fallback)=>{
    const cad=resolvedCAD?.get(part);
    const t=cad?.display??tessellate(part,{hardCaps:true});
    if(!t.indices.length)return;
    const physical=part.name!=="coax-dielectric"||!!p.dielectric_material;
    // An air-filled annulus is empty space, not a blue CAD solid.
    if(!physical)return;
    const geo=indexedGeometry(t),m=materials?.get(part.material);
    const opacity=m?materialOpacity(m):fallback.opacity??1;
    const material=new THREE.MeshBasicMaterial(m?{
      color:materialColor(m),transparent:opacity<1,opacity,depthWrite:opacity===1,side:THREE.DoubleSide
    }:fallback);
    const mesh=new THREE.Mesh(geo,material);
    mesh.name=part.name;mesh.userData.sectionSolid=physical;
    mesh.userData.sectionPriority=part.priority;
    mesh.userData.cadPriorityResolved=!!cad?.resolved;
    group.add(mesh);
  };
  primitive(parts[0],{color:0xd8a368});
  primitive(parts[1],{color:0xd8a368});
  primitive(parts[2],{color:0xd1d5db,transparent:true,opacity:.18,depthWrite:false,side:THREE.DoubleSide});
  const normal=new THREE.Vector3().setComponent(c.axis,1);
  const ring=(name,position,tint)=>{
    const mesh=new THREE.Mesh(new THREE.RingGeometry(c.ri,c.ro,64),new THREE.MeshBasicMaterial({
      color:tint,transparent:true,opacity:.65,side:THREE.DoubleSide,depthWrite:false,depthTest:true
    }));
    mesh.name=name;mesh.userData.coaxDiagnosticPlane=true;mesh.position.set(...c.a).setComponent(c.axis,position);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0,0,1),normal);mesh.renderOrder=5;group.add(mesh);
  };
  if(p.excite??p.enabled??false)ring("coax-excitation",c.feedPosition,color);
  ring("coax-measurement",c.measurementPosition,0x9d7bff);
  return group;
}

// A nearest-filtered ramp produces three discrete light bands without
// specular highlights. Outline weight is adapted to the projected model size.
function toonRamp() {
  const ramp = new THREE.DataTexture(new Uint8Array([72, 155, 255]), 3, 1, THREE.RedFormat);
  ramp.minFilter = ramp.magFilter = THREE.NearestFilter;
  ramp.generateMipmaps = false;
  ramp.needsUpdate = true;
  return ramp;
}

function indexedGeometry(t) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(t.positions, 3));
  geo.setIndex(new THREE.BufferAttribute(t.indices, 1));
  geo.computeVertexNormals();
  return geo;
}

const OUTLINE_COLOR = 0x312c30;
function silhouetteMaterial(viewportSize, outlineWidth) {
  const mat = new THREE.MeshBasicMaterial({
    color: OUTLINE_COLOR, side: THREE.BackSide, depthWrite: false, toneMapped: false,
  });
  mat.onBeforeCompile = shader => {
    shader.uniforms.outlineViewport = { value: viewportSize };
    shader.uniforms.outlineWidth = outlineWidth;
    shader.vertexShader = "uniform vec2 outlineViewport;\nuniform float outlineWidth;\n" + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace("#include <project_vertex>", `
      #include <project_vertex>
      // Project the outward normal, including perspective foreshortening.
      vec4 pn = projectionMatrix * vec4(normalMatrix * normal, 0.0);
      vec2 dir = (pn.xy * gl_Position.w - gl_Position.xy * pn.w) * outlineViewport;
      gl_Position.xy += dir / max(length(dir), 1e-6)
        * (2.0 * outlineWidth / outlineViewport) * gl_Position.w;
    `);
  };
  return mat;
}

export class Viewport {
  defaultObjectColor(m) { return "#" + materialColor(m).getHexString(); }

  constructor(container, { onPick, onHandle, onHandleMove, onHandleDrag, onScalarMove, onSectionMove }) {
    this.container = container;
    this.onPick = onPick;
    this.onHandle = onHandle || (() => {});
    this.onHandleMove = onHandleMove || (() => {});
    this.onHandleDrag = onHandleDrag || (() => {});
    this.onScalarMove = onScalarMove || (() => "");
    this.onSectionMove = onSectionMove || (() => {});
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: false });
    this.renderer.localClippingEnabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x000000, 0); // the CSS gradient behind the canvas is the background
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.perspective = new THREE.PerspectiveCamera(40, 1, 0.1, 1e6);
    this.orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1e6);
    this.camera = this.orthographic;
    this.camera.position.set(140, -140, 140);
    this.camera.up.set(0, 0, 1);
    this.camera.zoom = 1 / 100; // provisional framing until the first model fit
    this.camera.updateProjectionMatrix();
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this._basePanSpeed = this.controls.panSpeed;
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

    // A camera-relative key and neutral fill keep the cel bands legible.
    this.toonRamp = toonRamp();
    this.outlineViewport = new THREE.Vector2(1, 1);
    this.outlineWidth = { value: 1.35 };
    this.outlineLines = [];
    this.outlineCenter = new THREE.Vector3();
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
    this.keyLight.position.set(1, -1.5, 2);
    this.camera.add(this.keyLight);
    this.scene.add(this.camera);

    this.parts = new THREE.Group();
    this.cadPriority = new CadPriorityCache();
    this.intersectionOutlines = new THREE.Group();
    this.overlays = new THREE.Group();
    this.radiation = new THREE.Group();
    this.sections = new THREE.Group();
    this.meshView=new THREE.Group();
    this.pecView=new THREE.Group();
    this.pecView.visible=false;
    // A single world-space plane shared by CAD, native PEC and port geometry.
    this.sectionPlane = new THREE.Plane(new THREE.Vector3(0,0,1),0);
    this.sectionEnabled = false;
    this.sectionCuts = new THREE.Group();
    this.sectionCuts.name = "section-cut-faces";
    this.scene.add(this.sectionCuts);
    this._sectionCutsDirty = false;
    this.sectionPoint = new THREE.Vector3();
    this.sectionFlip = false;
    this.sectionPivot = new THREE.Group();
    this.scene.add(this.sectionPivot);
    this.sectionOutline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-.5,-.5,0),new THREE.Vector3(.5,-.5,0),
      new THREE.Vector3(.5,.5,0),new THREE.Vector3(-.5,.5,0)
    ]),new THREE.LineBasicMaterial({color:0x60a5fa,transparent:true,opacity:.85,depthWrite:false,toneMapped:false}));
    this.sectionOutline.visible=false;
    this.sectionOutline.raycast=()=>{};
    // The pivot stays unit scale so TransformControls remains independent of plane size.
    const face=new THREE.Mesh(new THREE.PlaneGeometry(1,1),new THREE.MeshBasicMaterial({
      color:0x60a5fa,side:THREE.DoubleSide,transparent:true,opacity:.12,depthWrite:false,toneMapped:false
    }));
    face.raycast=()=>{};
    this.sectionOutline.add(face);
    this.sectionPivot.add(this.sectionOutline);
    this.sectionSelected=false;
    this.sectionSphere=new THREE.Mesh(new THREE.SphereGeometry(1,16,12),new THREE.MeshBasicMaterial({
      color:0xffdf73,depthTest:false,depthWrite:false,toneMapped:false
    }));
    this.sectionSphere.name="section-offset-point";
    this.sectionSphere.visible=false;
    this.sectionSphere.renderOrder=25;
    this.sectionPivot.add(this.sectionSphere);
    this.scene.add(this.meshView,this.pecView);
    this.scene.add(this.parts, this.intersectionOutlines, this.overlays, this.radiation, this.sections);
    this.diagnosticObjects=new THREE.Group();
    this.diagnosticVectors=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({vertexColors:true,depthTest:false,toneMapped:false}));
    this.diagnosticVectors.frustumCulled=false;
    this.diagnosticVectors.renderOrder=22;
    this.scene.add(this.diagnosticObjects,this.diagnosticVectors);
    this.diagnosticLabels=[];
    this.axes = new THREE.AxesHelper(1);
    this.scene.add(this.axes);
    this.grid = null;
    this.options = { domain: false, grid: true, xray: false, patternQuad: false };
    this.selection = null;
    // A persistent, non-pickable world-space outline independent of CAD
    // materials, object groups and the camera focus animation.
    this.selectionBox = new THREE.Box3Helper(new THREE.Box3(),new THREE.Color(css("--accent") || "#5ab8ff"));
    this.selectionBox.name="selection-bounds";
    this.selectionBox.visible=false;
    this.selectionBox.material.depthTest=false;
    this.selectionBox.material.depthWrite=false;
    this.selectionBox.material.toneMapped=false;
    this.selectionBox.renderOrder=18;
    this.selectionBox.raycast=()=>{};
    this.scene.add(this.selectionBox);
    this.bounds = new THREE.Box3(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50));

    // Position handles of the selected object, plus a 3-axis translate gizmo on the active one.
    this.handles = new THREE.Group();
    this.scene.add(this.handles);
    this.handleKey = null;
    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setMode("translate");
    this.gizmo.setSpace("world");
    this.gizmo.size = matchMedia("(pointer: coarse)").matches ? 1.35 : 1;
    this.gizmo.addEventListener("mouseDown", () => { this._gizmoGrab = true; });
    this.gizmo.addEventListener("dragging-changed", e => {
      this.controls.enabled = !e.value;
      this.onHandleDrag(e.value, this.handleKey);
    });
    this.gizmo.addEventListener("objectChange", () => {
      const o = this.gizmo.object;
      if (o && this.gizmo.dragging) this.onHandleMove(o.userData.handleKey, o.position.toArray());
    });
    this.scene.add(this.gizmo);
    this.sectionGizmo = new TransformControls(this.camera,this.renderer.domElement);
    this.sectionGizmo.setMode("translate");
    this.sectionGizmo.setSpace("world");
    this.sectionGizmo.size=matchMedia("(pointer: coarse)").matches?1.35:1;
    this.sectionGizmo.enabled=false;
    this.sectionGizmo.visible=false;
    this.sectionGizmo.addEventListener("mouseDown",()=>{this._gizmoGrab=true;});
    this.sectionGizmo.addEventListener("dragging-changed",e=>{
      this.controls.enabled=!e.value;
      this.markDirty();
    });
    this.sectionGizmo.addEventListener("objectChange",()=>{
      if(!this.sectionEnabled||!this.sectionSelected)return;
      const normal=new THREE.Vector3(0,0,1).applyQuaternion(this.sectionPivot.quaternion).normalize();
      this.sectionPoint.copy(this.sectionPivot.position);
      this._applySectionPose(normal);
      this.onSectionMove(this.sectionPoint.toArray());
      this.markDirty();
    });
    this.sectionGizmo.addEventListener("change",()=>this.markDirty());
    this.scene.add(this.sectionGizmo);
    this.label = document.createElement("div");
    this.label.className = "handle-label";
    this.label.hidden = true;
    container.appendChild(this.label);
    this.guide = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.7, depthTest: false }));
    this.guide.renderOrder = 19;
    this.guide.visible = false;
    this.scene.add(this.guide);
    this._installScalarDrag();

    this.raycaster = new THREE.Raycaster();
    this._installPicking();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.applyTheme();
    this.resize();
    // Render on demand: only when the camera moves, a focus animation runs, or something
    // changed (any public method calls markDirty). Saves CPU/battery, e.g. during simulations.
    this._dirty = true;
    this.controls.addEventListener("change", () => { this._dirty = true; });
    this.gizmo.addEventListener("change", () => { this._dirty = true; });
    const loop = now => {
      const focusing = !!this._focus;
      this._stepFocus(now);
      const moved = this.controls.update();
      if (this._dirty || moved || focusing || this._scalar || this.gizmo.dragging || this.sectionGizmo.dragging) {
        this._dirty = false;
        // Handles keep a constant on-screen size.
        const touch = matchMedia("(pointer: coarse)").matches;
        this._updateClipPlanes();
        this.camera.updateMatrixWorld();
        const cameraPoint=new THREE.Vector3();
        const height=Math.max(1,this.renderer.domElement.clientHeight);
        const projectionScale=Math.abs(this.camera.projectionMatrix.elements[5]);
        for (const hnd of this.handles.children) {
          if(hnd.userData.handleKey==="result-probe"){
            // In an orthographic view the pixel scale is independent of depth.
            cameraPoint.copy(hnd.position).applyMatrix4(this.camera.matrixWorldInverse);
            const depth=this.camera.isOrthographicCamera ? 1 : Math.max(this.camera.near,-cameraPoint.z);
            const px=(touch?7:5.5)*(hnd===this._hover?1.15:1);
            hnd.scale.setScalar(Math.max(1e-6,px*2*depth/(height*projectionScale)));
          } else {
            const distance = this.camera.isOrthographicCamera
              ? 1 / (projectionScale * this._tanHalfFov())
              : hnd.position.distanceTo(this.camera.position);
            hnd.scale.setScalar(Math.max(1e-6, distance * 0.011 * (touch ? 1.5 : 1) * (hnd === this._hover ? 1.35 : 1)));
          }
        }
        if(this.sectionEnabled){
          cameraPoint.copy(this.sectionPivot.position).applyMatrix4(this.camera.matrixWorldInverse);
          const depth=this.camera.isOrthographicCamera?1:Math.max(this.camera.near,-cameraPoint.z);
          const px=touch?9:7;
          this.sectionSphere.scale.setScalar(Math.max(1e-6,px*2*depth/(height*projectionScale)));
        }
        this._refreshSectionCuts();
        this.updateDiagnosticLabels();
        this.updateOutlineStyle();
        this._renderRadiationDepth();
        this.renderer.render(this.scene, this.camera);
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  markDirty() { this._dirty = true; }

  // Use projected model size, not just camera distance: orthographic zoom,
  // perspective dolly and viewport size all affect the apparent line weight.
  // Full weight at 400 CSS px, diminishing continuously below that.
  updateOutlineStyle() {
    this.camera.updateMatrixWorld();
    const size = this.bounds.getSize(this.outlineCenter).length();
    this.bounds.getCenter(this.outlineCenter).applyMatrix4(this.camera.matrixWorldInverse);
    const depth = this.camera.isOrthographicCamera ? 1 :
      Math.max(this.camera.near, -this.outlineCenter.z);
    const pixels = size * this.outlineViewport.y *
      Math.abs(this.camera.projectionMatrix.elements[5]) / (2 * depth);
    const width = Math.min(1.35, Math.max(0, 1.35 * pixels / 400));
    this.outlineWidth.value = width;
    // WebGL native lines cannot reliably be narrower than one device pixel.
    // Simulate subpixel widths by reducing ink coverage rather than leaving
    // an opaque black line across a distant, few-pixel-wide part.
    const coverage = Math.min(1, width * this.renderer.getPixelRatio());
    for (const line of this.outlineLines) {
      line.material.opacity = line.material.userData.outlineOpacity * coverage;
    }
  }

  // Azimuth is measured from +X toward +Y; elevation is measured from XY.
  // Three.js discards the negative half-space, so flip reverses the retained side.
  setSectionPlane({enabled=false,point=[0,0,0],azimuth=0,elevation=90,flip=false,showPlane=false}={}){
    const a=THREE.MathUtils.degToRad(azimuth),e=THREE.MathUtils.degToRad(elevation);
    const n=new THREE.Vector3(Math.cos(e)*Math.cos(a),Math.cos(e)*Math.sin(a),Math.sin(e));
    // Make axis presets exact, including points lying on the plane.
    for(let i=0;i<3;i++)if(Math.abs(n.getComponent(i))<1e-12)n.setComponent(i,0);
    n.normalize();
    this.sectionFlip=!!flip;
    this.sectionPoint.set(...point);
    this.sectionPivot.position.copy(this.sectionPoint);
    this.sectionPivot.quaternion.setFromUnitVectors(new THREE.Vector3(0,0,1),n);
    this._applySectionPose(n);
    this.sectionOutline.visible=!!enabled&&!!showPlane;
    this.sectionSphere.visible=!!enabled;
    this._sizeSectionOutline();
    if(this.sectionEnabled!==!!enabled){
      this.sectionEnabled=!!enabled;
      this._syncSectionMaterials();
      // Editing a section takes precedence over object/port edit handles.
      this.gizmo.enabled=!enabled;
      this.gizmo.visible=!enabled&&!!this.gizmo.object;
      this.handles.visible=!enabled;
      this.selectSectionPoint(false);
    }
    this.markDirty();
  }

  _applySectionPose(normal){
    const n=normal.clone();
    for(let i=0;i<3;i++)if(Math.abs(n.getComponent(i))<1e-12)n.setComponent(i,0);
    if(this.sectionFlip)n.negate();
    this.sectionPlane.setFromNormalAndCoplanarPoint(n,this.sectionPoint);
    this._sectionCutsDirty=true;
  }

  selectSectionPoint(selected){
    this.sectionSelected=!!selected&&this.sectionEnabled;
    this.sectionSphere.material.color.set(this.sectionSelected?0xffb020:0xffdf73);
    this.sectionGizmo.enabled=this.sectionSelected;
    if(this.sectionSelected){
      if(this.sectionGizmo.object!==this.sectionPivot)this.sectionGizmo.attach(this.sectionPivot);
    }else if(this.sectionGizmo.object)this.sectionGizmo.detach();
    this.markDirty();
  }

  _sizeSectionOutline(){
    const b=this.bounds;
    const span=b.getSize(new THREE.Vector3()).length();
    this.sectionOutline.scale.setScalar(Math.max(1,span*1.2));
  }

  _syncSectionMaterials(){
    this._sectionCutsDirty=true;
    const planes=this.sectionEnabled?[this.sectionPlane]:null;
    const apply=root=>root.traverse(o=>{
      if(!o.material)return;
      // Diagnostic planes are not material volumes. In a section their
      // intersection is drawn as a line, never as a translucent filled ring.
      if(o.userData.coaxDiagnosticPlane)o.visible=!this.sectionEnabled;
      // Expanded silhouette hulls would leave a false surface at the cut.
      if(o.userData.outlineHull)o.visible=!this.sectionEnabled;
      for(const m of [].concat(o.material)){
        const active=!!m.clippingPlanes?.length;
        if(active!==this.sectionEnabled){m.clippingPlanes=planes;m.needsUpdate=true;}
        // Show the interior walls exposed by an uncapped cut.
        if(o.isMesh&&!o.userData.outlineHull&&root!==this.pecView){
          if(this.sectionEnabled&&m.userData.sectionOriginalSide===undefined){
            m.userData.sectionOriginalSide=m.side;m.side=THREE.DoubleSide;m.needsUpdate=true;
          }else if(!this.sectionEnabled&&m.userData.sectionOriginalSide!==undefined){
            m.side=m.userData.sectionOriginalSide;delete m.userData.sectionOriginalSide;m.needsUpdate=true;
          }
        }
      }
    });
    for(const root of [this.parts,this.intersectionOutlines,this.pecView])apply(root);
    for(const root of this.overlays.children)if(root.userData.overlay==="ports")apply(root);
  }

  _refreshSectionCuts(){
    if(!this._sectionCutsDirty)return;
    this._sectionCutsDirty=false;
    for(const child of [...this.sectionCuts.children]){
      this.sectionCuts.remove(child);child.geometry.dispose();child.material.dispose();
    }
    if(!this.sectionEnabled)return;
    const frame=sectionFrame(this.sectionPlane,this.bounds.getSize(new THREE.Vector3()).length()||1);
    const addCut=({triangles=[],lines=[]},color,order=24,lineColor=null)=>{
      if(triangles.length){
        const g=new THREE.BufferGeometry();
        g.setAttribute("position",new THREE.Float32BufferAttribute(triangles,3));
        const cap=new THREE.Mesh(g,hatchedSectionMaterial(color));
        cap.name="section-hatched-cap";cap.renderOrder=order;cap.raycast=()=>{};
        this.sectionCuts.add(cap);
      }
      if(lines.length){
        const g=new THREE.BufferGeometry();
        g.setAttribute("position",new THREE.Float32BufferAttribute(lines,3));
        const edge=new THREE.LineSegments(g,new THREE.LineBasicMaterial({
          color:lineColor??(css("--text")||"#283341"),depthWrite:false,toneMapped:false
        }));
        edge.name="section-intersection-line";edge.renderOrder=order+1;edge.raycast=()=>{};
        this.sectionCuts.add(edge);
      }
    };
    const add=(sources,color,order=24)=>addCut(sectionContours(sources,this.sectionPlane,frame),color,order);
    const cadSections=[];
    if(this.parts.visible)for(const group of this.parts.children){
      if(!group.visible)continue;
      const sources=new Map();
      for(const mesh of group.children){
        if(!mesh.isMesh||(!mesh.visible&&!mesh.userData.sectionOnly)||mesh.userData.outlineHull||mesh.material.visible===false)continue;
        const key=mesh.userData.sectionSource??mesh.id;
        if(!sources.has(key))sources.set(key,[]);
        sources.get(key).push({mesh,flat:!!mesh.userData.sectionFlat});
      }
      for(const list of sources.values()){
        const mesh=list[0].mesh;
        cadSections.push({list,color:mesh.material.color,priority:mesh.userData.sectionPriority??10});
      }
    }
    for(const group of this.overlays.children)if(group.visible&&group.userData.overlay==="ports"){
      group.traverse(mesh=>{
        if(mesh.visible&&mesh.userData.sectionSolid)cadSections.push({
          list:[{mesh}],color:mesh.material.color,priority:mesh.userData.sectionPriority??5
        });
        if(mesh.userData.coaxDiagnosticPlane){
          const {lines}=sectionContours([{mesh,flat:true}],this.sectionPlane,frame);
          addCut({lines},mesh.material.color,28,mesh.material.color);
        }
      });
    }
    // One priority order for both explicit CAD geometry and physical port solids.
    cadSections.sort((a,b)=>a.priority-b.priority);
    for(const {list,color} of cadSections)add(list,color);
    if(this.pecView.visible){
      const mesh=this.pecView.getObjectByName("native-pec-volume");
      if(mesh?.visible){
        const {positions,groups}=this._pecSectionData??{};
        if(positions&&groups?.some(g=>g.cellCorners?.length)){
          for(const g of groups){
            if(this._pecSectionHidden?.has(g.owner)||this._pecHiddenPorts?.has(g.portId)||!g.cellCorners?.length)continue;
            const triangles=pecCellSection(positions,g.cellCorners,this.sectionPlane,frame);
            addCut({triangles},g.color,26);
          }
          // Retain the true exposed surface/sheet intersections; internal
          // cell triangulation is never drawn as an outline.
          const {lines}=sectionContours([{mesh}],this.sectionPlane,frame);
          addCut({lines},0x9ca3af,26);
        }else{
          // Standalone sheets or older preview data: preserve visible
          // owner colors rather than inventing a single global cyan cap.
          const indices=mesh.geometry.index;
          for(const range of mesh.geometry.groups){
            const material=mesh.material[range.materialIndex];
            if(!material?.visible)continue;
            const geometry=new THREE.BufferGeometry();
            geometry.setAttribute("position",mesh.geometry.getAttribute("position"));
            geometry.setIndex(new THREE.BufferAttribute(indices.array.slice(range.start,range.start+range.count),1));
            geometry.userData.sectionSheets=mesh.geometry.userData.sectionSheets?.slice(range.start/3,(range.start+range.count)/3);
            const part=new THREE.Mesh(geometry,material);
            part.matrixAutoUpdate=false;part.matrix.copy(mesh.matrixWorld);
            add([{mesh:part}],material.color,26);
            geometry.dispose();
          }
        }
      }
    }
  }

  setPECGeometry(data){
    this._pecSectionData=null;
    for(const child of [...this.pecView.children]){
      this.pecView.remove(child);child.geometry.dispose();
      for(const m of [].concat(child.material))m.dispose();
    }
    if(data?.indices.length){
      const groups=data.ownership?.groups??[{owner:-1,color:"#38b9d0",edges:data.indices,triangles:data.volume?.triangles,wire:data.volume?.wire,sectionSheets:data.volume?.sectionSheets,cellCorners:data.volume?.cellCorners}];
      this._pecSectionData={positions:data.positions,groups:groups.map(g=>({owner:g.owner,portId:g.portId,key:g.key,color:g.color,cellCorners:g.cellCorners}))};
      const add=(key,name,create,material)=>{
        const count=groups.reduce((n,g)=>n+(g[key]?.length??0),0);
        if(!count)return;
        const indices=new Uint32Array(count),geo=new THREE.BufferGeometry(),materials=[];
        if(key==="triangles")geo.userData.sectionSheets=new Uint8Array(count/3);
        geo.setAttribute("position",new THREE.BufferAttribute(data.positions,3));
        let at=0;
        for(const group of groups){
          const part=group[key];if(!part?.length)continue;
          indices.set(part,at);geo.addGroup(at,part.length,materials.length);
          if(key==="triangles"&&group.sectionSheets?.length===part.length/3)geo.userData.sectionSheets.set(group.sectionSheets,at/3);
          at+=part.length;
          const m=material(group.color);m.userData.pecOwner=group.owner;m.userData.pecPortId=group.portId;m.userData.pecGroup=group.key;materials.push(m);
        }
        geo.setIndex(new THREE.BufferAttribute(indices,1));
        if(key==="triangles")geo.computeVertexNormals();
        const obj=create(geo,materials);obj.name=name;obj.renderOrder=key==="triangles"?20:21;this.pecView.add(obj);
      };
      add("triangles","native-pec-volume",(g,m)=>new THREE.Mesh(g,m),color=>new THREE.MeshStandardMaterial({color,side:THREE.DoubleSide,flatShading:true,roughness:.8,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1}));
      add("wire","native-pec-cell-grid",(g,m)=>new THREE.LineSegments(g,m),color=>new THREE.LineBasicMaterial({color:new THREE.Color(color).multiplyScalar(.65),depthTest:true,depthWrite:false,toneMapped:false}));
      add("edges","native-pec-edges",(g,m)=>new THREE.LineSegments(g,m),color=>new THREE.LineBasicMaterial({color,depthTest:false,depthWrite:false,toneMapped:false}));
    }
    if(this.sectionEnabled)this._syncSectionMaterials();
    this.markDirty();
  }

  setPECColor(key,color){
    for(const g of this._pecSectionData?.groups??[])if(g.key===key)g.color=color;
    this._sectionCutsDirty=true;
    for(const child of this.pecView.children)for(const m of [].concat(child.material))if(m.userData.pecGroup===key){
      m.color.set(color);if(child.name==="native-pec-cell-grid")m.color.multiplyScalar(.65);
    }
    this.markDirty();
  }

  setPECVisibility(hidden,hiddenPorts=new Set()){
    const changed=(previous,current)=>!previous||previous.size!==current.size||[...current].some(k=>!previous.has(k));
    if(changed(this._pecSectionHidden,hidden)||changed(this._pecHiddenPorts,hiddenPorts))this._sectionCutsDirty=true;
    this._pecSectionHidden=new Set(hidden);
    this._pecHiddenPorts=new Set(hiddenPorts);
    for(const child of this.pecView.children)for(const m of [].concat(child.material)){
      const visible=!hidden.has(m.userData.pecOwner)&&!hiddenPorts.has(m.userData.pecPortId);
      if(m.visible!==visible)this._sectionCutsDirty=true;
      m.visible=visible;
    }
    this.markDirty();
  }

  setPECMode(mode){
    if(this._sectionPECMode!==mode){this._sectionPECMode=mode;this._sectionCutsDirty=true;}
    this.parts.visible=mode==="cad"||mode==="overlay";
    this.intersectionOutlines.visible=this.parts.visible;
    this._syncSelectionBox();
    this.pecView.visible=mode!=="cad";
    for(const child of this.pecView.children){
      child.visible=child.name==="native-pec-edges"?mode==="edges":mode!=="edges";
      if(child.name==="native-pec-volume")for(const m of [].concat(child.material)){
        const overlay=mode==="overlay";
        if(m.transparent!==overlay){m.transparent=overlay;m.needsUpdate=true;}
        m.opacity=overlay ? .65 : 1;m.depthWrite=!overlay;
      }
    }
    this.markDirty();
  }

  setMeshView(data,opacity=.45){
    for(const child of [...this.meshView.children]){
      this.meshView.remove(child);child.geometry.dispose();child.material.dispose();
    }
    if(data)for(const [key,color,alpha] of [["regular",0x7899ba,opacity],["smallest",0xff4141,Math.min(1,opacity+.4)],["absorbing",0xf5ae45,Math.min(1,opacity+.25)]]){
      if(!data[key]?.length)continue;
      const geo=new THREE.BufferGeometry();
      geo.setAttribute("position",new THREE.Float32BufferAttribute(data[key],3));
      const material=new THREE.LineBasicMaterial({color,opacity:alpha,transparent:true,depthWrite:false,toneMapped:false});
      const o=new THREE.LineSegments(geo,material);
      o.name="mesh-"+key;o.renderOrder=5;this.meshView.add(o);
    }
    this.markDirty();
  }

  setDiagnosticObjects(records){
    for(const child of [...this.diagnosticObjects.children]){
      this.diagnosticObjects.remove(child);child.geometry.dispose();child.material.dispose();
    }
    for(const r of records){
      if(r.enabled===false||!r.start||!r.stop)continue;
      try{
        const tf=transformer(r),a=r.start,b=r.stop,vertices=[];
        if(![...a,...b].every(Number.isFinite))continue;
        const corners=Array.from({length:8},(_,i)=>tf([i&1?b[0]:a[0],i&2?b[1]:a[1],i&4?b[2]:a[2]]));
        for(let i=0;i<8;i++)for(const mask of [1,2,4])if(!(i&mask))vertices.push(...corners[i],...corners[i|mask]);
        if(a.every((v,i)=>v===b[i])){
          const p=corners[0];for(let k=0;k<3;k++){const x=[...p],y=[...p];x[k]-=1;y[k]+=1;vertices.push(...x,...y);}
        }
        const geometry=new THREE.BufferGeometry();geometry.setAttribute("position",new THREE.Float32BufferAttribute(vertices,3));
        const line=new THREE.LineSegments(geometry,new THREE.LineBasicMaterial({color:0x39a9ff,transparent:true,opacity:.45,toneMapped:false}));
        this.diagnosticObjects.add(line);
      }catch{ /* unresolved geometry is reported in Checks */ }
    }
    this.markDirty();
  }

  setDiagnosticFrame(arrows){
    const positions=[],colors=[],labels=[];
    const segment=(a,b,c)=>{positions.push(...a.toArray(),...b.toArray());colors.push(c.r,c.g,c.b,c.r,c.g,c.b);};
    for(const arrow of arrows){
      const a=new THREE.Vector3(...arrow.position),v=new THREE.Vector3(...arrow.vector),length=v.length(),c=new THREE.Color(arrow.color);
      if(length>1e-8){
        const b=a.clone().add(v),u=v.clone().normalize(),p=new THREE.Vector3().crossVectors(u,Math.abs(u.z)<.9?new THREE.Vector3(0,0,1):new THREE.Vector3(0,1,0)).normalize();
        const q=new THREE.Vector3().crossVectors(u,p).normalize(),h=Math.min(length*.28,2.5);
        const back=b.clone().addScaledVector(u,-h);
        segment(a,b,c);
        for(const side of [p,q])for(const sign of [-1,1])segment(b,back.clone().addScaledVector(side,sign*h*.45),c);
      }
      if(arrow.label)labels.push({position:a,text:arrow.label,color:arrow.color});
    }
    const geo=new THREE.BufferGeometry();
    geo.setAttribute("position",new THREE.Float32BufferAttribute(positions,3));
    geo.setAttribute("color",new THREE.Float32BufferAttribute(colors,3));
    this.diagnosticVectors.geometry.dispose();this.diagnosticVectors.geometry=geo;
    while(this.diagnosticLabels.length>labels.length)this.diagnosticLabels.pop().el.remove();
    labels.forEach((label,i)=>{
      let item=this.diagnosticLabels[i];
      if(!item){
        const el=document.createElement("span");
        el.style.cssText="position:absolute;pointer-events:none;z-index:5;white-space:nowrap;font-size:11px;background:#151b25cc;padding:2px 4px;border-radius:3px";
        this.container.append(el);item={el};this.diagnosticLabels.push(item);
      }
      Object.assign(item,label);item.el.textContent=label.text;item.el.style.color=label.color;
    });
    this.markDirty();
  }

  updateDiagnosticLabels(){
    const w=this.renderer.domElement.clientWidth,h=this.renderer.domElement.clientHeight;
    for(const item of this.diagnosticLabels){
      const p=item.position.clone().project(this.camera);
      item.el.hidden=p.z>1||p.z< -1||Math.abs(p.x)>1||Math.abs(p.y)>1;
      item.el.style.left=((p.x+1)*w/2+6)+"px";
      item.el.style.top=((1-p.y)*h/2-14)+"px";
    }
  }

  // Fit depth to the scene, not just to the distance from the orbit target.
  // A close dolly or projection switch can otherwise put the eye inside the
  // model/mesh and the near plane slices the geometry diagonally.
  _updateClipPlanes() {
    const camera=this.camera;
    const bounds=this.bounds.clone();
    if(this.domainBox&&(this.options.domain||this.meshView.children.length))
      bounds.union(this.domainBox);
    for(const group of [this.meshView,this.pecView,this.radiation,this.sections,this.diagnosticObjects])
      if(group.visible&&group.children.length)bounds.union(new THREE.Box3().setFromObject(group));
    if(this.grid?.visible)bounds.union(new THREE.Box3().setFromObject(this.grid));
    const distance=Math.max(1e-6,camera.position.distanceTo(this.controls.target));
    const forward=camera.getWorldDirection(new THREE.Vector3());
    const plan=cameraClipPlan({position:camera.position.toArray(),forward:forward.toArray(),
      min:bounds.min.toArray(),max:bounds.max.toArray(),distance,zoom:camera.zoom,
      orthographic:camera.isOrthographicCamera});
    if(Math.abs(plan.shift)>1e-9)camera.position.addScaledVector(forward,-plan.shift);
    this.controls.panSpeed=this._basePanSpeed/(camera.isOrthographicCamera?1:plan.zoom);
    if(camera.near!==plan.near||camera.far!==plan.far||camera.zoom!==plan.zoom){
      camera.near=plan.near;camera.far=plan.far;camera.zoom=plan.zoom;
      camera.updateProjectionMatrix();
    }
  }

  applyTheme() {
    this._dirty = true;
    this.scene.background = null;
    if(this.sectionEnabled)this._sectionCutsDirty=true;
    if (this.radiationQuad) this.radiationQuad.material.uniforms.lineColor.value.set(css("--text") || "#64748b");
    if (this.grid) this._makeGrid(this.gridSize);
  }

  resize() {
    this._dirty = true;
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.outlineViewport.set(w, h);
    this.perspective.aspect = w / h;
    this.orthographic.left = -w / h;
    this.orthographic.right = w / h;
    this.setBottomInset(this.bottomInset || 0);
  }

  // Shift the rendered image up by half of an overlay's height (phone sheets).
  setBottomInset(px) {
    this._dirty = true;
    this.bottomInset = px;
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    if (px > 0) this.camera.setViewOffset(w, h, 0, Math.min(px, h * 0.9) / 2, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  _installPicking() {
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener("pointerdown", e => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    el.addEventListener("pointerup", e => {
      if (!down) return;
      if (this._gizmoGrab) { this._gizmoGrab = false; down = null; return; }
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const quick = performance.now() - down.t < 450;
      down = null;
      if (moved > 6 || !quick) return; // it was an orbit/pan gesture
      const r = el.getBoundingClientRect();
      const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      this.raycaster.setFromCamera(ndc, this.camera);
      this.raycaster.params.Line.threshold = this.bounds.getSize(new THREE.Vector3()).length() / 150;
      if(this.sectionEnabled){
        if(this.raycaster.intersectObject(this.sectionSphere,false).length){
          this.selectSectionPoint(true);return;
        }
        this.selectSectionPoint(false);
      }
      const hh = !this.sectionEnabled && this.raycaster.intersectObjects(this.handles.children, false).find(x => x.object.userData.kind !== "scalar");
      if (hh) { this.onHandle(hh.object.userData.handleKey); return; }
      const targets = [...(this.parts.visible?this.parts.children:[]), ...this.overlays.children.filter(o => o.userData.ref)];
      const hit = this.raycaster.intersectObjects(targets, true).find(h => {
        let o = h.object;
        while (o && !o.userData.ref) o = o.parent;
        if(this.sectionEnabled&&h.object.material?.clippingPlanes?.length&&this.sectionPlane.distanceToPoint(h.point)<0)return false;
        return o && o.visible;
      });
      let o = hit?.object;
      while (o && !o.userData.ref) o = o.parent;
      this.onPick(o ? o.userData.ref : null);
    });
  }

  _makeGrid(size) {
    if (this.grid) { this.scene.remove(this.grid); this.grid.geometry.dispose(); }
    this.gridSize = size;
    const step = Math.pow(10, Math.floor(Math.log10(size / 4)));
    const divisions = Math.min(400, Math.round(size / step));
    this.grid = new THREE.GridHelper(divisions * step, divisions, new THREE.Color(css("--grid-major") || "#3a5068"),
      new THREE.Color(css("--grid-minor") || "#22344a"));
    this.grid.rotation.x = Math.PI / 2;
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.45;
    this.grid.visible = this.options.grid;
    this.scene.add(this.grid);
  }

  // model = { geometry:[resolved comps], ports, materials, domain, mesh, hidden:Set<index> }
  update(model) {
    this._dirty = true;
    const disposed = new Set();
    for (const g of [this.parts, this.intersectionOutlines, this.overlays]) {
      g.traverse(o => {
        for (const resource of [o.geometry, o.material]) {
          if (resource && !disposed.has(resource)) { resource.dispose(); disposed.add(resource); }
        }
      });
      g.clear();
    }
    const errors = [];
    const seamMeshes = [];
    this.outlineLines.length = 0;
    const mats = new Map((model.materials || []).map(m => [m.name, m]));
    const box = new THREE.Box3();
    // A script instance arrives as { __parts: [primitive…] }: all its pieces share one
    // group (one ref), so clicking any piece selects the whole object.
    const visibleParts=model.geometry.flatMap((g,i)=>g&&!model.hidden?.has(i)?(g.__parts||[g]):[]);
    const coaxParts=new Map();
    for(const [index,local] of (model.ports||[]).entries()){
      try{
        const p=worldPort(local);
        if(p.type==="coaxial"&&!model.hiddenPorts?.has(String(p.id??index+1)))coaxParts.set(index,coaxCADParts(p));
      }catch{/* invalid ports are reported by preflight */}
    }
    const portSolids=[...coaxParts.values()].flat().filter(part=>part.name!=="coax-dielectric"||part.material);
    const resolvedCAD=this.cadPriority.resolve([...visibleParts,...portSolids]);
    model.geometry.forEach((g, index) => {
      if (!g) return; // unresolved parameters or a script still running; reported by the editor
      const group = new THREE.Group();
      for (const part of g.__parts || [g]) {
        const cad=resolvedCAD.get(part);
        let t;
        try { t = cad?.display ?? tessellate(part); } catch (e) { errors.push({ index, message: (g.__parts ? `${part.name}: ` : "") + e.message }); continue; }
        if(cad?.error)errors.push({index,message:(g.__parts ? `${part.name}: ` : "")+cad.error+" (unresolved preview)"});
        if(!t.indices.length)continue; // fully replaced by a higher-priority solid
        // The welded geometry is useful for continuous silhouette normals;
        // cylinder caps use separate render vertices for a sharp 90° rim.
        const shape = part.shape ?? part.type;
        const welded = indexedGeometry(t);
        const hardCaps = !cad?.resolved && (shape === "cylinder" || shape === "cylindrical_shell");
        const geo = hardCaps ? indexedGeometry(tessellate(part, { hardCaps: true }))
          : shape === "box" ? welded.toNonIndexed() : welded;
        if (shape === "box") geo.computeVertexNormals();
        const m = mats.get(part.material);
        const dielectric = m?.type === "dielectric";
        const alpha=materialOpacity(m);
        const opacity=this.options.xray?Math.min(alpha,.35):alpha;
        const translucent=opacity<1;
        const interior=cad?.resolved?null:concentricWireInterior(part,visibleParts);
        if(interior&&interior.wire_diameter===part.wire_diameter){geo.dispose();if(welded!==geo)welded.dispose();continue;}
        if (!model.hidden?.has(index) && !translucent && !this.options.xray) {
          seamMeshes.push({ index, mesh: intersectionMesh(t) });
        }
        // PEC and conductive shells are closed material volumes, not
        // translucent skins. Draw their inner and outer surfaces using their
        // actual winding, just like a solid conductor. Only sheets need both sides.
        const mat = new THREE.MeshToonMaterial({
          color: /^#[0-9a-f]{6}$/i.test(g.editor_color ?? "") ? g.editor_color : materialColor(m),
          gradientMap: this.toonRamp, toneMapped: false,
          transparent: translucent, opacity,
          side: t.flat ? THREE.DoubleSide : THREE.FrontSide,
          depthWrite: !translucent,
          polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
        });
        mat.userData.base = { transparent: mat.transparent, opacity: mat.opacity, depthWrite: mat.depthWrite };
        const mesh = new THREE.Mesh(geo, mat);
        mesh.userData.cadPriorityResolved=!!cad?.resolved;
        mesh.userData.sectionFlat=t.flat;
        mesh.userData.sectionSource=mesh.id;
        mesh.userData.sectionPriority=Number(part.priority??10);
        mesh.renderOrder = dielectric ? 2 : 1;
        group.add(mesh);
        if(interior && opacity>0){
          const inner=tessellate(interior);
          for(let j=0;j<inner.indices.length;j+=3){
            const k=inner.indices[j+1];inner.indices[j+1]=inner.indices[j+2];inner.indices[j+2]=k;
          }
          const wall=new THREE.Mesh(indexedGeometry(inner),mat);
          wall.userData.sectionSource=mesh.id;
          // Opaque nested wires also need their true inner contour in the cut,
          // without altering their normal unsectioned surface rendering.
          wall.userData.sectionOnly=!translucent;
          wall.visible=translucent;
          wall.renderOrder=mesh.renderOrder;
          group.add(wall);
        }

        // Crease lines show actual CAD edges (not triangulation or cylinder
        // facets). A back-face hull adds the view-dependent outer silhouette.
        mesh.visible=opacity>0;
        // Wire/helix surfaces represent smooth round conductors. Their
        // polygonal cross-section and bend rings are tessellation, not CAD
        // creases. Retain silhouettes and actual inter-object intersections.
        if (opacity>0 && (cad?.resolved || shape !== "wire" && shape !== "helix")) {
          const edgeMat = new THREE.LineBasicMaterial({
            color: OUTLINE_COLOR, toneMapped: false, transparent: true,
            opacity: translucent ? Math.min(.38,opacity) : 1, depthWrite: false,
          });
          edgeMat.userData.base = { transparent: true, opacity: edgeMat.opacity, depthWrite: false };
          edgeMat.userData.outlineOpacity = edgeMat.opacity;
          const edges = new THREE.LineSegments(new THREE.EdgesGeometry(welded, 35), edgeMat);
          edges.renderOrder = 3;
          edges.raycast = () => {}; // outlines must not intercept CAD selection
          group.add(edges);
          this.outlineLines.push(edges);
        }
        if (!t.flat && !translucent) {
          const hull = new THREE.Mesh(welded, silhouetteMaterial(this.outlineViewport, this.outlineWidth));
          hull.userData.outlineHull = true;
          hull.renderOrder = 2;
          hull.raycast = () => {};
          group.add(hull);
        } else if (welded !== geo) welded.dispose();
      }
      if (!group.children.length) return;
      group.userData.ref = { kind: "geometry", index };
      group.visible = !model.hidden?.has(index);
      this.parts.add(group);
      if (group.visible) box.expandByObject(group);
    });

    // Intersections are not edges of either individual primitive. Draw the
    // actual shared surface curves, depth-tested against every opaque solid.
    for (const seam of modelIntersections(seamMeshes)) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(seam.positions, 3));
      const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
        color: OUTLINE_COLOR, toneMapped: false, depthTest: true, depthWrite: false, transparent: true,
      }));
      line.material.userData.outlineOpacity = 1;
      this.outlineLines.push(line);
      line.userData.intersection = [seam.a, seam.b];
      line.renderOrder = 4;
      line.raycast = () => {};
      this.intersectionOutlines.add(line);
    }

    const nums = v => Array.isArray(v) && v.length === 3 && v.every(x => typeof x === "number" && Number.isFinite(x));
    if (model.domain && nums(model.domain.start) && nums(model.domain.stop)) {
      const a = new THREE.Vector3(...model.domain.start), b = new THREE.Vector3(...model.domain.stop);
      const helper = new THREE.Box3Helper(new THREE.Box3(a.clone().min(b), a.clone().max(b)), new THREE.Color(css("--domain") || "#6f8fb0"));
      helper.material.transparent = true;
      helper.material.opacity = 0.7;
      helper.visible = this.options.domain;
      helper.userData.overlay = "domain";
      this.overlays.add(helper);
      this.domainBox = new THREE.Box3(a.clone().min(b), a.clone().max(b));
    } else this.domainBox = null;

    (model.mesh?.refinements||[]).forEach((local,index)=>{
      if(local?.enabled===false||!nums(local?.start)||!nums(local?.stop))return;
      let r;try{r=worldRefinement(local);}catch{return;}
      const a=new THREE.Vector3(...r.start),b=new THREE.Vector3(...r.stop);
      const helper=new THREE.Box3Helper(new THREE.Box3(a.clone().min(b),a.clone().max(b)),0x9d7bff);
      helper.userData.overlay="domain";
      helper.userData.ref={kind:"refinement",index};
      this.overlays.add(helper);
    });

    (model.ports || []).forEach((local, index) => {
      if (!local || !nums(local.start) || !nums(local.stop)) return;
      let p;try{p=worldPort(local);}catch{return;}
      const a = new THREE.Vector3(...p.start), b = new THREE.Vector3(...p.stop);
      const color = p.excite ? 0xff4d5e : 0xff9aa6;
      const lumped = p.type === "lumped" || p.type === "lumped_port";
      const coax = p.type === "coaxial";
      const group = lumped ? buildLumpedPortOverlay(p, color) : coax ? buildCoaxPortOverlay(p,color,{parts:coaxParts.get(index),resolvedCAD,materials:mats}) : new THREE.Group();
      const lo = a.clone().min(b), hi = a.clone().max(b);
      const size = hi.clone().sub(lo);
      if (!lumped && !coax && (size.x || size.y || size.z)) {
        const fill = new THREE.Mesh(new THREE.BoxGeometry(Math.max(size.x, 0.05), Math.max(size.y, 0.05), Math.max(size.z, 0.05)),
          new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.3, depthWrite: false }));
        fill.position.copy(lo.clone().add(hi).multiplyScalar(0.5));
        group.add(fill);
      }
      // No always-on terminal marker. It sat on `start` only, and took its
      // size from the whole model (diag * 0.006), so on a 15-element Yagi it
      // became a 7.9 mm ball inside a 4 mm feed gap -- wider than the gap it
      // was marking and as thick as a director. Selecting the port already
      // puts a grab handle on BOTH terminals, and those keep a constant
      // on-screen size, so they stay usable at any zoom.
      group.userData.ref = { kind: "port", index };
      group.userData.overlay = "ports";
      group.visible = !model.hiddenPorts?.has(String(p.id??index+1));
      this.overlays.add(group);
      if(coax){try{const c=coaxPortSpec(p);box.expandByPoint(new THREE.Vector3(...c.lo)).expandByPoint(new THREE.Vector3(...c.hi));}catch{box.expandByPoint(a).expandByPoint(b);}}
      else box.expandByPoint(a).expandByPoint(b);
    });

    if (box.isEmpty()) box.copy(this.domainBox || new THREE.Box3(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50)));
    const first = !this._fitted;
    this.bounds = box;
    this._sizeSectionOutline();
    if(this.sectionEnabled)this._syncSectionMaterials();
    const pattern = this._radiationRecord;
    this._radiationRecord = undefined;
    this.setRadiation(pattern);
    const diag = box.getSize(new THREE.Vector3()).length() || 100;
    this.axes.scale.setScalar(diag * 0.18);
    const gridSize = Math.max(10, Math.ceil(diag * 1.5));
    if (!this.grid || Math.abs(gridSize - this.gridSize) / this.gridSize > 0.5) this._makeGrid(gridSize);
    // The construction grid represents the global XY plane, not the bottom
    // of the model's bounding box. Negative-Z geometry must not move it.
    this.grid.position.set(0, 0, 0);
    this.setSelection(this.selection);
    if (first) { this._fitted = true; this.view("fit"); }
    return errors;
  }

  // Directivity surface uses normalized E-field amplitude, not power or a physical radius.
  // The peak display radius surrounds the model and uses the same angular convention as NF2FF.
  setRadiation(record) {
    if (record === this._radiationRecord) return;
    this._radiationRecord = record;
    this._dirty = true;
    if (this.radiationQuad) {
      this.radiationQuad.removeFromParent();
      this.radiationQuad.geometry.dispose();
      this.radiationQuad.material.dispose();
      this.radiationQuad = null;
      this._radiationDepthTarget.dispose();
      this._radiationDepthTarget = null;
      this._radiationDepthScene.children[0].material.dispose();
      this._radiationDepthScene.clear();
      this._radiationDepthScene = null;
    }
    for (const o of this.radiation.children) {
      o.geometry.dispose();
      o.material.dispose();
    }
    this.radiation.clear();
    this._sectionKey = null;
    this._clearSections();
    if (!record?.radiation_valid) return;
    const { theta_deg: theta, phi_deg: phi, directivity_dbi: db, max_directivity_dbi: peak } = record;
    if (!theta?.length || !phi?.length || !Number.isFinite(peak)) return;
    const radius = 1.65 * Math.max(10, ...this.bounds.min.toArray().map(Math.abs), ...this.bounds.max.toArray().map(Math.abs));
    this.radiationRadius = radius;
    const pos = [], colors = [], indices = [];
    const color = new THREE.Color();
    const n = phi.length;
    for (let i = 0; i < theta.length; i++) {
      const t = theta[i] * Math.PI / 180;
      for (let j = 0; j < n; j++) {
        const f = phi[j] * Math.PI / 180;
        const level = db[i]?.[j];
        const r = Number.isFinite(level) ? radius * Math.min(1, 10 ** ((level - peak) / 20)) : 0;
        pos.push(r * Math.sin(t) * Math.cos(f), r * Math.sin(t) * Math.sin(f), r * Math.cos(t));
        color.setHSL(0.67 * (1 - Math.max(0, Math.min(1, (Number.isFinite(level) ? level - peak + 30 : 0) / 30))), 0.85, 0.55);
        colors.push(color.r, color.g, color.b);
        if (i + 1 < theta.length) {
          const a = i * n + j, b = i * n + (j + 1) % n;
          indices.push(a, b, a + n, b, b + n, a + n);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    this.radiation.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false,
    })));
    this._syncRadiationQuad();
  }

  _syncRadiationQuad() {
    const surface = this.radiation.children[0];
    if (!this.options.patternQuad || !surface) {
      if (this.radiationQuad) this.radiationQuad.visible = false;
      return;
    }
    if (!this.radiationQuad) {
      const { phi_deg } = this._radiationRecord;
      // Rasterize the grid on the exact existing triangles. Interpolated
      // angular coordinates draw quads, never the triangulation diagonals.
      const geo = surface.geometry.toNonIndexed();
      geo.deleteAttribute("normal");
      geo.deleteAttribute("color");
      geo.setAttribute("gridCoord", new THREE.Float32BufferAttribute(
        quadGridCoordinates(surface.geometry.index.array, phi_deg), 2));
      // Separate depth buffer: hide rear grid fragments without making the
      // translucent radiation surface occlude CAD, cuts or probe handles.
      const target = new THREE.WebGLRenderTarget(1, 1, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        depthBuffer: true, stencilBuffer: false,
      });
      target.depthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
      target.depthTexture.minFilter = target.depthTexture.magFilter = THREE.NearestFilter;
      this._radiationDepthTarget = target;
      this._radiationDepthScene = new THREE.Scene();
      this._radiationDepthScene.add(new THREE.Mesh(surface.geometry, new THREE.MeshBasicMaterial({
        colorWrite: false, side: THREE.DoubleSide,
      })));
      const material = new THREE.ShaderMaterial({
        uniforms: {
          lineColor: { value: new THREE.Color(css("--text") || "#64748b") },
          patternDepth: { value: target.depthTexture },
          bufferSize: { value: new THREE.Vector2(1, 1) },
          pixelRatio: { value: this.renderer.getPixelRatio() },
        },
        vertexShader: `
          attribute vec2 gridCoord;
          varying vec2 vGrid;
          void main() {
            vGrid = gridCoord;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform vec3 lineColor;
          uniform sampler2D patternDepth;
          uniform vec2 bufferSize;
          uniform float pixelRatio;
          varying vec2 vGrid;
          // The derivative gives angular cells per CSS pixel. Fade crowded
          // minor lines, preserving coarser lines on actual sample boundaries.
          vec2 gridLevel(float stepSize, vec2 rate) {
            vec2 dist = abs(fract(vGrid / stepSize + 0.5) - 0.5) * stepSize / rate;
            vec2 stroke = 1.0 - smoothstep(vec2(0.18), vec2(0.85), dist);
            vec2 density = 1.0 - smoothstep(vec2(1.0/14.0), vec2(1.0/6.0), rate / stepSize);
            return stroke * density;
          }
          void main() {
            vec2 rate = max(fwidth(vGrid) * pixelRatio, vec2(0.00001));
            vec2 grid = max(max(gridLevel(1.0, rate), gridLevel(2.0, rate)),
                            max(gridLevel(4.0, rate), gridLevel(8.0, rate)));
            float nearest = texture2D(patternDepth, gl_FragCoord.xy / bufferSize).r;
            float tolerance = max(0.0000005, fwidth(gl_FragCoord.z) * 0.75);
            if (gl_FragCoord.z > nearest + tolerance) discard;
            float alpha = max(grid.x, grid.y) * 0.25;
            if (alpha < 0.005) discard;
            gl_FragColor = vec4(lineColor, alpha);
            #include <colorspace_fragment>
          }
        `,
        transparent: true, depthWrite: false, depthTest: true,
        side: THREE.DoubleSide, forceSinglePass: true, toneMapped: false,
      });
      const overlay = new THREE.Mesh(geo, material);
      overlay.renderOrder = 3;
      overlay.name = "Radiation quad mesh";
      surface.add(overlay);
      this.radiationQuad = overlay;
    }
    this.radiationQuad.visible = true;
  }

  _renderRadiationDepth() {
    if (!this.radiationQuad?.visible) return;
    const renderer = this.renderer, target = this._radiationDepthTarget;
    const uniforms = this.radiationQuad.material.uniforms;
    renderer.getDrawingBufferSize(uniforms.bufferSize.value);
    uniforms.pixelRatio.value = renderer.getPixelRatio();
    target.setSize(uniforms.bufferSize.value.x, uniforms.bufferSize.value.y);
    this.camera.updateMatrixWorld();
    const previous = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(target);
      renderer.render(this._radiationDepthScene, this.camera);
    } finally {
      renderer.setRenderTarget(previous);
    }
  }

  _clearSections() {
    for (const child of this.sections.children) {
      child.geometry.dispose();
      child.material.dispose();
    }
    this.sections.clear();
  }

  setSections(planes, point = [0, 0, 0]) {
    const key = JSON.stringify([planes, point]);
    if (key === this._sectionKey) return;
    this._sectionKey = key;
    this._clearSections();
    this._dirty = true;
    const surface = this.radiation.children[0]?.geometry;
    if (!surface) return;
    const positions = surface.attributes.position.array, indices = surface.index.array;
    const radius = this.radiationRadius;
    for (const [name, axis, color] of [["YZ",0,0xff6978],["XZ",1,0x53da9a],["XY",2,0x61adff]]) {
      if (!planes.includes(name)) continue;
      const offset = point[axis];
      const coords = planeSegments(positions, indices, axis, offset, Math.max(1e-6, radius * 1e-7));
      const square = new THREE.PlaneGeometry(radius * 2.1, radius * 2.1);
      if (axis === 0) square.rotateY(Math.PI / 2);
      if (axis === 1) square.rotateX(Math.PI / 2);
      const plane = new THREE.Mesh(square, new THREE.MeshBasicMaterial({
        color, transparent: true, opacity: 0.055, depthWrite: false, side: THREE.DoubleSide,
      }));
      plane.position.setComponent(axis, offset);
      plane.userData.section = name;
      this.sections.add(plane);
      if (!coords.length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(coords, 3));
      const line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 }));
      line.renderOrder = 15;
      line.userData.section = name;
      this.sections.add(line);
    }
  }

  setOption(key, value) {
    this._dirty = true;
    this.options[key] = value;
     if (key === "patternQuad") this._syncRadiationQuad();
    if (key === "grid" && this.grid) this.grid.visible = value;
    this.overlays.children.forEach(o => { if (o.userData.overlay === key) o.visible = value || (o.userData.ref?.kind==="refinement"&&this.selection?.kind==="refinement"&&o.userData.ref.index===this.selection.index); });
    this._syncSelectionBox();
  }

  _syncSelectionBox() {
    const helper=this.selectionBox,ref=this.selection;
    helper.visible=false;
    if(!ref||!["geometry","port"].includes(ref.kind))return;
    const parent=ref.kind==="geometry"?this.parts:this.overlays;
    if(!parent.visible)return;
    const group=parent.children.find(g=>g.userData.ref?.kind===ref.kind&&g.userData.ref.index===ref.index);
    if(!group?.visible)return;
    group.updateWorldMatrix(true,true);
    helper.box.setFromObject(group);
    if(helper.box.isEmpty())return;
    helper.material.color.set(css("--accent")||"#5ab8ff");
    helper.visible=true;
  }

  setSelection(ref) {
    this._dirty = true;
    this.selection = ref;
    this._syncSelectionBox();
    // Selection does not alter any material, silhouette or seam visibility.
    for (const line of this.intersectionOutlines.children) line.visible = !this.options.xray;
    for (const group of [...this.parts.children, ...this.overlays.children]) {
      const r = group.userData.ref;
      if (!r) continue;
      const on = ref && r.kind === ref.kind && r.index === ref.index;
      if(r.kind==="refinement"){
        group.visible=!!on||this.options.domain;
        group.material.color.set(on?0xcbb6ff:0x9d7bff);
      }
      group.traverse(o => {
        if (o.isMesh && o.material?.emissive) {
          // Highlight only the selected object; preserve every material's opacity.
          o.material.emissive.set(on ? css("--select-glow") || "#2d7fd0" : 0x000000);
          o.material.emissiveIntensity = on ? 0.14 : 0;
        }
      });
    }
  }

  // Smoothly re-centre on the selected object and bring it to a comfortable size.
  focus(ref) {
    const group = [...this.parts.children, ...this.overlays.children].find(g =>
      g.userData.ref && ref && g.userData.ref.kind === ref.kind && g.userData.ref.index === ref.index);
    if (!group) return;
    const box = new THREE.Box3().setFromObject(group);
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, this.bounds.getSize(new THREE.Vector3()).length() / 40, 0.5);
    const h = Math.max(1, this.container.clientHeight);
    const covered = h / Math.max(h * 0.3, h - Math.min(this.bottomInset || 0, h * 0.7)); // part hidden by a phone sheet
    const dist = r / Math.sin((this.perspective.fov * Math.PI / 180) / 2) * 1.8 * covered * (this.perspective.aspect < 1 ? 1 / this.perspective.aspect ** 0.5 : 1);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this._focus = { t0: performance.now(), fromT: this.controls.target.clone(), toT: c,
      fromZoom: this.camera.zoom, toZoom: 1 / (dist * this._tanHalfFov()),
      fromP: this.camera.isOrthographicCamera ? this.camera.position.clone() :
        this.controls.target.clone().lerp(this.camera.position,1/this.camera.zoom),
      toP: c.clone().add(dir.multiplyScalar(dist)) };
  }
  _stepFocus(now) {
    const f = this._focus;
    if (!f) return;
    const k = Math.min(1, (now - f.t0) / 380), e = 1 - (1 - k) ** 3;
    this.controls.target.lerpVectors(f.fromT, f.toT, e);
    this.camera.position.lerpVectors(f.fromP, f.toP, e);
    if (this.camera.isOrthographicCamera) {
      this.camera.zoom = THREE.MathUtils.lerp(f.fromZoom, f.toZoom, e);
      this.camera.updateProjectionMatrix();
    } else {
      // Focus interpolation uses the virtual (uncompensated) perspective eye.
      this.camera.zoom=1;
      this.camera.updateProjectionMatrix();
    }
    this.camera.lookAt(this.controls.target);
    if (k >= 1) this._focus = null;
  }

  // handles: point {key, kind:"point", pos, axes:[bool×3]} → 3-axis gizmo when active;
  //          scalar {key, kind:"scalar", base, dir, dist, enabled} → slides along base + dir·t;
  //          action {key, kind:"action", pos} → tap only (e.g. insert a wire vertex).
  setHandles(list, activeKey, snap) {
    this._dirty = true;
    this.snap = snap || 0;
    const keep = new Map(this.handles.children.map(o => [o.userData.handleKey, o]));
    const want = new Set();
    const accent = new THREE.Color(css("--accent") || "#5ab8ff");
    const geoms = this._handleGeoms ??= {
      point: new THREE.SphereGeometry(1, 16, 12), scalar: new THREE.OctahedronGeometry(1.25), action: new THREE.SphereGeometry(0.75, 12, 8),
    };
    for (const hd of list) {
      const kind = hd.kind || "point";
      want.add(hd.key);
      let o = keep.get(hd.key);
      if (o && o.userData.kind !== kind) { this.handles.remove(o); o.material.dispose(); o = null; }
      if (!o) {
        o = new THREE.Mesh(geoms[kind], new THREE.MeshBasicMaterial({ depthTest: false, transparent: true }));
        o.renderOrder = 20;
        o.userData.handleKey = hd.key;
        o.userData.kind = kind;
        this.handles.add(o);
      }
      const dragging = (this.gizmo.dragging && this.gizmo.object === o) || this._scalar?.object === o;
      if (kind === "scalar") {
        if (!dragging) {
          o.userData.base = new THREE.Vector3(...hd.base);
          o.userData.dir = new THREE.Vector3(...hd.dir).normalize();
        }
        o.userData.enabled = hd.enabled;
        if (!dragging) o.position.copy(o.userData.base).addScaledVector(o.userData.dir, hd.dist);
        o.material.color.set(hd.enabled ? 0xffb020 : 0x7d8796);
        o.material.opacity = hd.enabled ? 1 : 0.6;
      } else {
        if (!dragging) o.position.set(...hd.pos);
        const active = hd.key === activeKey;
        o.material.color.set(hd.key === "result-probe" ? (active ? 0xffb020 : 0xffdf73) : kind === "action" ? 0x5fd08a : active ? accent : 0xffffff);
        o.material.opacity = kind === "action" ? 0.9 : active ? 1 : 0.85;
        o.userData.axes = hd.axes || [false, false, false];
        o.userData.size = 1;
        o.userData.snap = hd.snap;
      }
    }
    for (const [k, o] of keep) if (!want.has(k) && this._scalar?.object !== o) { this.handles.remove(o); o.material.dispose(); }
    const target = this.handles.children.find(o => o.userData.handleKey === activeKey && o.userData.kind === "point");
    this.handleKey = target ? activeKey : null;
    if (target && target.userData.axes.some(Boolean)) {
      if (this.gizmo.object !== target) this.gizmo.attach(target);
      [this.gizmo.showX, this.gizmo.showY, this.gizmo.showZ] = target.userData.axes;
      this.gizmo.setTranslationSnap(target.userData.snap || snap || null); // a script's `step` wins
    } else if (this.gizmo.object) this.gizmo.detach();
    if(this.sectionEnabled)this.gizmo.visible=false;
  }

  _rayAt(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    return this.raycaster.ray;
  }
  _hitScalar(e) {
    this._rayAt(e);
    return this.raycaster.intersectObjects(this.handles.children, false)
      .map(x => x.object).find(o => o.userData.kind === "scalar" ? o.userData.enabled : o.userData.kind === "action") || null;
  }
  // Scalar handles slide along a line; runs in the capture phase so orbit/gizmo never see the grab.
  _installScalarDrag() {
    const el = this.container;
    el.addEventListener("pointerdown", e => {
      if (this.sectionEnabled || (e.pointerType === "mouse" && e.button !== 0)) return;
      const o = this._hitScalar(e);
      if (!o || o.userData.kind !== "scalar") return;
      e.stopPropagation();
      e.preventDefault();
      this.controls.enabled = false;
      this._scalar = { object: o, id: e.pointerId };
      this.onHandleDrag(true, o.userData.handleKey);
      const move = ev => {
        if (ev.pointerId !== this._scalar?.id) return;
        const ray = this._rayAt(ev);
        const B = o.userData.base, D = o.userData.dir, V = ray.direction, w0 = B.clone().sub(ray.origin);
        const b = D.dot(V), denom = 1 - b * b;
        if (denom < 1e-6) return; // looking straight down the handle's line
        let t = (b * V.dot(w0) - D.dot(w0)) / denom;
        if (this.snap) t = Math.round(t / this.snap) * this.snap;
        const text = this.onScalarMove(o.userData.handleKey, t);
        if (text === null) return; // rejected (out of range)
        o.position.copy(B).addScaledVector(D, t);
        this._dirty = true;
        const span = Math.max(Math.abs(t), this.bounds.getSize(new THREE.Vector3()).length() * 0.05);
        this.guide.geometry.setFromPoints([B.clone().addScaledVector(D, -span * 0.15), B.clone().addScaledVector(D, t + Math.sign(t || 1) * span * 0.3)]);
        this.guide.visible = true;
        const r = this.container.getBoundingClientRect();
        this.label.textContent = text;
        this.label.style.left = `${ev.clientX - r.left + 14}px`;
        this.label.style.top = `${ev.clientY - r.top - 34}px`;
        this.label.hidden = false;
      };
      const up = ev => {
        if (ev.pointerId !== this._scalar?.id) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        this._scalar = null;
        this.controls.enabled = true;
        this.guide.visible = false;
        this.label.hidden = true;
        this.onHandleDrag(false, o.userData.handleKey);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    }, { capture: true });
    // Hover feedback (desktop): enlarge the handle under the pointer.
    el.addEventListener("pointermove", e => {
      if (this.sectionEnabled){
        if(e.pointerType==="mouse"&&!e.buttons){
          this._rayAt(e);
          el.style.cursor=this.raycaster.intersectObject(this.sectionSphere,false).length?"pointer":"";
        }
        return;
      }
      if (this._scalar || e.pointerType !== "mouse" || e.buttons) return;
      this._rayAt(e);
      const o = this.raycaster.intersectObjects(this.handles.children, false)[0]?.object || null;
      if (this._hover !== o) this._dirty = true;
      this._hover = o;
      el.style.cursor = o ? (o.userData.kind === "scalar" ? (o.userData.enabled ? "grab" : "not-allowed") : "pointer") : "";
    });
  }

  _tanHalfFov() {
    return Math.tan(THREE.MathUtils.degToRad(this.perspective.fov / 2));
  }

  // Switch cameras without resetting the orbit target or viewing direction.
  // Match vertical scale at the target plane, where the two projections agree.
  setProjection(orthographic) {
    const old = this.camera;
    const camera = orthographic ? this.orthographic : this.perspective;
    if (camera === old) return;
    this._focus = null;
    // Finish depth compensation on the source camera before matching its scale.
    this._updateClipPlanes();
    const distance = Math.max(1e-9, old.position.distanceTo(this.controls.target));
    const halfHeight = old.isOrthographicCamera
      ? (old.top - old.bottom) / (2 * old.zoom)
      : distance * this._tanHalfFov() / old.zoom;
    camera.position.copy(old.position);
    camera.quaternion.copy(old.quaternion);
    camera.up.copy(old.up);
    camera.zoom = orthographic
      ? (camera.top - camera.bottom) / (2 * halfHeight)
      : distance * this._tanHalfFov() / halfHeight;
    this.scene.remove(old);
    this.camera = camera;
    this.scene.add(camera);
    camera.add(this.keyLight);
    this.controls.object = camera;
    this.gizmo.camera = camera;
    this.sectionGizmo.camera = camera;
    this.resize();
    this._updateClipPlanes();
    this._dirty = true;
    this.updateOrientationCube();
  }

  // Snap orientation in place; unlike Fit, don't recenter or change zoom.
  snapDirection(direction, resetUp = true) {
    this._focus = null;
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    const distance = Math.max(1e-9, this.camera.position.distanceTo(this.controls.target));
    const dir = new THREE.Vector3(...direction).normalize();
    // Avoid the OrbitControls polar singularity with a stable Z-up heading.
    if (Math.hypot(dir.x,dir.y) < 1e-6) dir.y = -0.0001 * Math.sign(dir.z);
    if (resetUp) this.camera.up.set(0,0,1);
    this.camera.position.copy(this.controls.target).addScaledVector(dir.normalize(), distance);
    this.controls.update();
    this._updateClipPlanes();
    this.controls.enableDamping = damping;
    this._dirty = true;
    this.updateOrientationCube();
  }

  stepView(action) {
    this._focus = null;
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (action === "roll-left" || action === "roll-right") {
      // A quarter turn around the sight line, without orbiting the target.
      this.camera.up.set(0,1,0).applyQuaternion(this.camera.quaternion)
        .applyAxisAngle(dir, action === "roll-left" ? -Math.PI/2 : Math.PI/2);
      this.controls.update();
    } else {
      const horizontal = action === "left" || action === "right";
      const axis = new THREE.Vector3(horizontal?0:1,horizontal?1:0,0).applyQuaternion(this.camera.quaternion);
      dir.applyAxisAngle(axis, (action === "left" || action === "up" ? 1 : -1)*Math.PI/4);
      this.snapDirection(dir.toArray(), false);
    }
    this._updateClipPlanes();
    this.controls.enableDamping = damping;
    this._dirty = true;
    this.updateOrientationCube();
  }

  mountOrientationCube(svg) {
    const ns = "http://www.w3.org/2000/svg";
    const make = (tag,attrs={}) => {
      const el = document.createElementNS(ns,tag);
      for (const [k,val] of Object.entries(attrs)) el.setAttribute(k,val);
      return el;
    };
    const activate = (el,label,fn) => {
      el.setAttribute("role","button"); el.setAttribute("aria-label",label);
      const title=make("title"); title.textContent=label; el.append(title);
      // Pointer activation should not draw Chromium's rectangular SVG focus ring.
      // Keep tabindex and the polygon-shaped focus indicator for keyboard users.
      el.addEventListener("pointerdown",e=>e.preventDefault());
      el.addEventListener("click",fn);
      el.addEventListener("keydown",e=>{
        if(e.key==="Enter"||e.key===" "){e.preventDefault();fn();}
      });
    };
    this.orientationFaces = [];
    const body=make("g",{class:"cube-body"}); svg.append(body);
    const names=[["Left","Right"],["Front","Back"],["Bottom","Top"]];
    const bevel=0.56; // wider chamfers give corners a substantially larger hit area
    // A genuinely chamfered cube: one region per physical face, edge or corner.
    // The central panels, bevels and corners have independent hit targets.
    for (let x=-1;x<=1;x++) for(let y=-1;y<=1;y++) for(let z=-1;z<=1;z++){
      const direction=[x,y,z],active=[0,1,2].filter(i=>direction[i]!==0);
      if(!active.length) continue;
      const region=["","face","edge","corner"][active.length];
      const normal=new THREE.Vector3(...direction).normalize();
      const points=[];
      const push=values=>points.push(new THREE.Vector3(...values));
      let horiz,vert;
      if(region==="face"){
        const k=active[0],sign=direction[k];
        // Label baselines follow the actual projected face, not the screen.
        horiz=new THREE.Vector3(...(k===0?[0,sign,0]:k===1?[-sign,0,0]:[1,0,0]));
        vert=new THREE.Vector3(...(k===2?[0,sign,0]:[0,0,1]));
        for(const [u,w] of [[-1,-1],[1,-1],[1,1],[-1,1]])
          points.push(normal.clone().addScaledVector(horiz,u*bevel).addScaledVector(vert,w*bevel));
      } else {
        for(const k of active){
          const p=direction.map((s,i)=>s*(i===k?1:bevel));
          if(region==="corner")push(p);
          else {
            const free=[0,1,2].find(i=>!direction[i]);
            for(const t of [-bevel,bevel]){const q=p.slice();q[free]=t;push(q);}
          }
        }
        // Sort bevel vertices cyclically around their centre.
        const center=points.reduce((sum,p)=>sum.add(p),new THREE.Vector3()).multiplyScalar(1/points.length);
        const u=points[0].clone().sub(center).normalize(),w=normal.clone().cross(u);
        points.sort((a,b)=>Math.atan2(a.clone().sub(center).dot(w),a.clone().sub(center).dot(u))-
          Math.atan2(b.clone().sub(center).dot(w),b.clone().sub(center).dot(u)));
      }
      const label=direction.map((s,i)=>s?names[i][s>0?1:0]:"").filter(Boolean).join(" / ");
      const group=make("g"),polygon=make("polygon",{"data-direction":direction.join(","),"data-region":region});
      activate(polygon,"View "+label,()=>this.snapDirection(direction));
      group.append(polygon);
      let text=null,dot=null;
      if(region==="face"){
        text=make("text",{"text-anchor":"middle","dominant-baseline":"central",class:"cube-face-label"});
        text.textContent=label;group.append(text);
      }else if(region==="corner"){
        dot=make("ellipse",{class:"cube-corner-dot",rx:2.3,ry:2.3});group.append(dot);
      }
      body.append(group);
      this.orientationFaces.push({normal,group,polygon,points,text,dot,horiz,vert});
    }
    // RGB triad follows the same camera rotation, offset below the cube.
    const axes=make("g",{class:"cube-axes","aria-hidden":"true"});svg.append(axes);
    this.orientationAxes=["X","Y","Z"].map((name,i)=>{
      const line=make("line",{"data-axis":name}),text=make("text",{"data-axis":name,"text-anchor":"middle","dominant-baseline":"central"});
      text.textContent=name;axes.append(line,text);
      return {line,text,dir:new THREE.Vector3(i===0?1:0,i===1?1:0,i===2?1:0)};
    });
    const arrows=make("g",{class:"cube-arrows"});svg.append(arrows);
    for(const [action,label,d] of [
      ["up","Orbit up","M60 3 54 11H66Z"],["down","Orbit down","M60 117 54 109H66Z"],
      ["left","Orbit left","M3 57 11 51V63Z"],["right","Orbit right","M117 57 109 51V63Z"],
      ["roll-left","Roll left 90 degrees","M42 5Q25 8 17 22L13 17 12 30 25 29 21 25Q30 13 44 10Z"],
      ["roll-right","Roll right 90 degrees","M78 5Q95 8 103 22L107 17 108 30 95 29 99 25Q90 13 76 10Z"],
    ]){
      const path=make("path",{d,"data-view-step":action,tabindex:0});
      activate(path,label,()=>this.stepView(action));arrows.append(path);
    }
    this.controls.addEventListener("change",()=>this.updateOrientationCube());
    this.updateOrientationCube();
  }

  updateOrientationCube() {
    if (!this.orientationFaces) return;
    const inverse=this.camera.quaternion.clone().invert();
    const project=p=>{
      const q=p.clone().applyQuaternion(inverse);
      return [60+25*q.x,57-25*q.y];
    };
    for(const {normal,group,polygon,points,text,dot,horiz,vert} of this.orientationFaces){
      const depth=normal.clone().applyQuaternion(inverse).z;
      const visible=depth>0.015;
      group.style.display=visible?"":"none";
      polygon.setAttribute("tabindex",visible?"0":"-1");
      if(!visible)continue;
      polygon.setAttribute("points",points.map(p=>project(p).join(",")).join(" "));
      if(text){
        const [x,y]=project(normal),u=horiz.clone().applyQuaternion(inverse),v=vert.clone().applyQuaternion(inverse);
        // Apply the face's projected 2D basis so the text lies on the face.
        text.setAttribute("transform",`matrix(${u.x} ${-u.y} ${-v.x} ${v.y} ${x} ${y})`);
        text.style.display=depth>0.24?"":"none";
      }
      if(dot){
        const center=points.reduce((sum,p)=>sum.add(p),new THREE.Vector3()).multiplyScalar(1/points.length);
        const [x,y]=project(center);dot.setAttribute("cx",x);dot.setAttribute("cy",y);
      }
    }
    for(const {line,text,dir} of this.orientationAxes){
      const q=dir.clone().applyQuaternion(inverse),x=24+18*q.x,y=94-18*q.y;
      line.setAttribute("x1",24);line.setAttribute("y1",94);line.setAttribute("x2",x);line.setAttribute("y2",y);
      text.setAttribute("x",24+23*q.x);text.setAttribute("y",94-23*q.y);
      text.style.display=Math.hypot(q.x,q.y)>0.3?"":"none";
    }
  }

  view(name) {
    if (name === "perspective" || name === "iso") {
      this.setProjection(name === "iso");
      return;
    }
    this._dirty = true;
    this._focus = null;
    // Finish any pending damped orbit or pan before applying the exact preset pose.
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
    const target = (this.bounds.isEmpty() ? new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)) : this.bounds.clone());
    if (this.radiation.children.length) target.union(new THREE.Box3().setFromObject(this.radiation));
    const c = target.getCenter(new THREE.Vector3());
    const r = Math.max(target.getSize(new THREE.Vector3()).length() / 2, 1);
    const dist = r / Math.sin((this.perspective.fov * Math.PI / 180) / 2) * (this.perspective.aspect < 1 ? 1.25 / this.perspective.aspect ** 0.5 : 1.05);
    const camera = this.camera;
    if (camera.isOrthographicCamera) {
      const aspect = this.perspective.aspect;
      const halfHeight = 1.05 * r / Math.min(1, aspect);
      camera.zoom = 1 / halfHeight;
    } else {
      camera.zoom = 1;
    }
    camera.up.set(0, 0, 1);
    camera.updateProjectionMatrix();
    const dirs = {
      perspective: [1, -1.25, 0.9], iso: [1, -1, 1], top: [0, -0.0001, 1], bottom: [0, 0.0001, -1], front: [0, -1, 0],
      back: [0, 1, 0], right: [1, 0, 0], left: [-1, 0, 0],
    };
    const d = new THREE.Vector3(...(dirs[name] || (camera.isOrthographicCamera ? dirs.iso : dirs.perspective))).normalize();
    this.camera.position.copy(c.clone().add(d.multiplyScalar(dist)));
    this.controls.target.copy(c);
    this.controls.update();
    this._updateClipPlanes();
    this.updateOrientationCube();
  }

  screenshot() {
    // Composite onto the themed background; the live canvas is transparent.
    this.scene.background = new THREE.Color(css("--viewport-bg") || "#0e1726");
    this._refreshSectionCuts();
    this._updateClipPlanes();
    this.updateOutlineStyle();
    this._renderRadiationDepth();
    this.renderer.render(this.scene, this.camera);
    const url = this.renderer.domElement.toDataURL("image/png");
    this.scene.background = null;
    return url;
  }
}
