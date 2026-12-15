// Attribute only existing native Yee edges. This is a geometric inference,
// not native object IDs. Priority ties, unsupported shapes and forced curve
// edges outside a winning PEC volume remain explicitly unassigned.
import {rotationMatrix, transformer, helixPoints, worldPort, coaxPortSpec, solverBounds} from "../geometry.js";
const EPS=1e-5;
const palette=["#26b9d1","#efaa42","#ad86ef","#56c783","#f07191","#639dff","#d0c54b","#e8794d"];
const colorFor=i=>{
  if(i<palette.length)return palette[i];
  const h=((i*137.508)%360)/60,c=.64,x=c*(1-Math.abs(h%2-1)),m=.18;
  const rgb=h<1?[c,x,0]:h<2?[x,c,0]:h<3?[0,c,x]:h<4?[0,x,c]:h<5?[x,0,c]:[c,0,x];
  return "#"+rgb.map(v=>Math.round(255*(v+m)).toString(16).padStart(2,"0")).join("");
};
const norm2=v=>v[0]*v[0]+v[1]*v[1]+v[2]*v[2];
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function capsule(a,b,r){
  const d=sub(b,a),q=norm2(d),lo=a.map((v,i)=>Math.min(v,b[i])-r-EPS),hi=a.map((v,i)=>Math.max(v,b[i])+r+EPS);
  return {lo,hi,inside:p=>{const t=q?Math.max(0,Math.min(1,dot(sub(p,a),d)/q)):0;return norm2(p.map((v,i)=>v-a[i]-t*d[i]))<=(r+EPS)**2;}};
}
const boundsHit=(p,lo,hi)=>p.every((v,i)=>v>=lo[i]-EPS&&v<=hi[i]+EPS);
function capsuleTree(s){
  const lo=[0,1,2].map(i=>Math.min(...s.map(x=>x.lo[i]))),hi=[0,1,2].map(i=>Math.max(...s.map(x=>x.hi[i])));
  if(s.length<=8)return p=>boundsHit(p,lo,hi)&&s.some(x=>boundsHit(p,x.lo,x.hi)&&x.inside(p));
  const axis=hi.map((v,i)=>v-lo[i]).indexOf(Math.max(...hi.map((v,i)=>v-lo[i])));
  s.sort((a,b)=>a.lo[axis]+a.hi[axis]-b.lo[axis]-b.hi[axis]);
  const mid=s.length>>1,L=capsuleTree(s.slice(0,mid)),R=capsuleTree(s.slice(mid));
  return p=>boundsHit(p,lo,hi)&&(L(p)||R(p));
}
function predicate(g){
  const shape=g.shape??g.type,T=transformer(g);
  if(shape==="wire"||shape==="helix"){
    const points=(shape==="wire"?g.points:helixPoints(g)).map(T);
    return capsuleTree(points.slice(1).map((b,i)=>capsule(points[i],b,g.wire_diameter/2)));
  }
  if(shape==="cylinder"||shape==="cylindrical_shell"){
    const a=T(g.start),b=T(g.stop),d=sub(b,a),q=norm2(d),w=shape==="cylinder"?0:g.thickness/2,ri=w?g.radius-w:0,ro=g.radius+w;
    return p=>{const v=sub(p,a),t=dot(v,d)/q;if(t<-EPS||t>1+EPS)return false;const r2=norm2(v.map((x,i)=>x-d[i]*t));return r2<=(ro+EPS)**2&&r2>=Math.max(0,ri-EPS)**2;};
  }
  if(shape==="sphere"||shape==="spherical_shell"){
    const c=T(g.center),w=shape==="sphere"?0:g.thickness/2,ri=w?g.radius-w:0,ro=g.radius+w;
    return p=>{const d=norm2(sub(p,c));return d<=(ro+EPS)**2&&d>=Math.max(0,ri-EPS)**2;};
  }
  if(shape==="box"){
    const m=rotationMatrix(g.transform?.rotate_deg??[0,0,0]),s=g.transform?.translate??[0,0,0];
    return p=>boundsHit([0,1,2].map(j=>m.reduce((v,row,i)=>v+row[j]*(p[i]-s[i]),0)),g.start,g.stop);
  }
  return null;
}
export function attributePEC(data,config,owners=[]){
  const materials=new Map((config.materials??[]).map(m=>[m.name,m.type]));
  const groups=[],byKey=new Map(),parts=[];
  const group=(key,owner,label,portId=null)=>{
    if(byKey.has(key))return byKey.get(key);
    const i=groups.length;byKey.set(key,i);
    groups.push({key,owner,label,portId,color:owner===-1?"#9ca3af":colorFor(i-1),edges:[],triangles:[],wire:[],sectionSheets:[],cellCorners:[],edgeCount:0});
    return i;
  };
  const unknown=group("unknown",-1,"Unattributed / shared");
  const add=(g,type,index)=>{
    if(!["pec","dielectric","conductive","conducting_sheet","lumped_rlc"].includes(type))return;
    const inside=predicate(g);
    let bounds=null;
    try{
      bounds=solverBounds(g);
      if((g.shape??g.type)==="spherical_shell")bounds=[bounds[0].map(x=>x-g.thickness/2),bounds[1].map(x=>x+g.thickness/2)];
    }catch{}
    parts.push({inside,bounds,type,index,priority:Math.trunc(Number(g.priority??10))});
  };
  for(const [i,g] of (config.geometry??[]).entries()){
    if(g.enabled===false)continue;
    const owner=owners[i]??i,type=materials.get(g.material);
    const index=type==="pec"?group("g"+owner,owner,g.name??"Object "+(owner+1)):unknown;
    add(g,type,index);
  }
  for(const [i,raw] of (config.ports??config.sources??[]).entries()){
    const p=worldPort(raw);
    if(p.type!=="coaxial")continue;
    const c=coaxPortSpec(p),priority=Math.trunc(Number(p.priority??5)),base={start:c.a,stop:c.b,priority};
    const label=p.name??"Port "+(p.id??i+1),portId=String(p.id??i+1);
    add({...base,shape:"cylinder",radius:c.ri},"pec",group("p"+i+"c",-2,label+" core",portId));
    add({...base,shape:"cylindrical_shell",radius:(c.ro+c.rs)/2,thickness:c.rs-c.ro},"pec",group("p"+i+"s",-2,label+" shield",portId));
    if(p.dielectric_material)add({...base,shape:"cylindrical_shell",radius:(c.ri+c.ro)/2,thickness:c.ro-c.ri,priority:priority-1},"dielectric",unknown);
  }
  parts.sort((a,b)=>b.priority-a.priority);
  const at=p=>{
    let best=null,index=unknown;
    for(const part of parts){
      if(best!==null&&part.priority<best)break;
      // Unsupported geometry is conservative: never use its AABB as a PEC
      // ownership assertion, only to mark possibly competing attribution.
      if(Array.isArray(part.bounds)&&part.bounds.length===2&&!boundsHit(p,part.bounds[0],part.bounds[1]))continue;
      if(part.inside&&!part.inside(p))continue;
      const k=part.inside&&part.type==="pec"?part.index:unknown;
      if(best===null){best=part.priority;index=k;}
      else if(index!==k)index=unknown;
    }
    return index;
  };
  const pos=data.positions,points=new Int32Array(data.pointCount).fill(-2);
  const point=i=>[pos[3*i],pos[3*i+1],pos[3*i+2]];
  for(let i=0;i<data.indices.length;i+=2){
    const a=data.indices[i],b=data.indices[i+1],p=point(a),q=point(b),k=at(p.map((v,j)=>(v+q[j])/2));
    groups[k].edges.push(a,b);groups[k].edgeCount++;
    for(const v of [a,b])points[v]=points[v]===-2||points[v]===k?k:unknown;
  }
  // A face touching multiple ownership groups is left gray instead of
  // inventing a material interface. Raw edges retain their own attribution.
  for(const [key,stride] of [["triangles",3],["wire",2]]){
    const indices=data.volume?.[key]??[];
    for(let i=0;i<indices.length;i+=stride){
      const k=points[indices[i]],owner=k>=0&&Array.from({length:stride},(_,j)=>points[indices[i+j]]).every(x=>x===k)?k:unknown;
      for(let j=0;j<stride;j++)groups[owner][key].push(indices[i+j]);
      if(key==="triangles")groups[owner].sectionSheets.push(data.volume?.sectionSheets?.[i/3]??0);
    }
  }
  // Attribute actual reconstructed cells using the same priority/material
  // predicate as native surface edges. Ambiguous ownership stays gray.
  const cells=data.volume?.cellCorners??[];
  for(let i=0;i<cells.length;i+=2){
    const a=cells[i],b=cells[i+1],p=point(a),q=point(b);
    const owner=at(p.map((v,j)=>(v+q[j])/2));
    groups[owner].cellCorners.push(a,b);
  }
  for(const g of groups){for(const k of ["edges","triangles","wire","cellCorners"])g[k]=Uint32Array.from(g[k]);g.sectionSheets=Uint8Array.from(g.sectionSheets);}
  return {groups};
}
