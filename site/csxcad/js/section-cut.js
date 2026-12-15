// Build exact triangle/plane intersection lines and conservative closed-loop caps.
// Open chains (including partially hidden PEC boundaries) never invent a solid.
import * as THREE from "three";

export function sectionFrame(plane, span=1){
  const origin=plane.coplanarPoint(new THREE.Vector3()),n=plane.normal.clone();
  const u=new THREE.Vector3(Math.abs(n.z)<.9?0:1,0,Math.abs(n.z)<.9?1:0).cross(n).normalize();
  const v=n.clone().cross(u);
  return {origin,n,u,v,eps:Math.max(1e-8,span*1e-8)};
}

export function sectionContours(sources,plane,frame){
  const {origin,n,u,v,eps}=frame,points=[],bins=new Map(),solid=new Map(),sheet=new Map();
  const point=(x,y)=>{
    const i=Math.round(x/eps),j=Math.round(y/eps);
    for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++){
      for(const id of bins.get((i+a)+":"+(j+b))??[]){
        const p=points[id];if(Math.hypot(p.x-x,p.y-y)<=eps*1.5)return id;
      }
    }
    const id=points.length,key=i+":"+j;points.push(new THREE.Vector2(x,y));
    if(!bins.has(key))bins.set(key,[]);bins.get(key).push(id);return id;
  };
  const add=(map,a,b)=>{
    if(a===b)return;const key=a<b?a+":"+b:b+":"+a;
    if(!map.has(key))map.set(key,[a,b]);
  };
  for(const {mesh,flat=false} of sources){
    const g=mesh.geometry,p=g.getAttribute("position"),idx=g.index;
    if(!p)continue;
    mesh.updateWorldMatrix(true,false);
    const local=plane.clone().applyMatrix4(mesh.matrixWorld.clone().invert());
    const d=local.normal,c=local.constant;
    const dist=i=>{const h=d.x*p.getX(i)+d.y*p.getY(i)+d.z*p.getZ(i)+c;return Math.abs(h)<=eps*.1?0:h;};
    const ranges=Array.isArray(mesh.material)?g.groups.filter(r=>mesh.material[r.materialIndex]?.visible!==false):[{start:0,count:idx?.count??p.count}];
    const get=i=>idx?idx.getX(i):i;
    const position=new THREE.Vector3(),other=new THREE.Vector3();
    const intersection=(a,b,da,db)=>{
      position.fromBufferAttribute(p,a);other.fromBufferAttribute(p,b);
      position.lerp(other,da/(da-db)).applyMatrix4(mesh.matrixWorld).sub(origin);
      return point(position.dot(u),position.dot(v));
    };
    for(const {start,count} of ranges){
      for(let k=start;k+2<start+count;k+=3){
        const a=get(k),b=get(k+1),c=get(k+2),da=dist(a),db=dist(b),dc=dist(c);
        // Treat exactly coplanar vertices as retained. Entire coplanar faces
        // are already displayed by the original mesh and need no new cap.
        if((da>=0&&db>=0&&dc>=0)||(da<0&&db<0&&dc<0))continue;
        const hit=[];
        if((da<0)!==(db<0))hit.push(intersection(a,b,da,db));
        if((db<0)!==(dc<0))hit.push(intersection(b,c,db,dc));
        if((dc<0)!==(da<0))hit.push(intersection(c,a,dc,da));
        if(hit.length===2)add(flat||g.userData.sectionSheets?.[k/3]?sheet:solid,hit[0],hit[1]);
      }
    }
  }
  const graph=new Map();
  for(const [a,b] of solid.values()){
    if(!graph.has(a))graph.set(a,[]);if(!graph.has(b))graph.set(b,[]);
    graph.get(a).push(b);graph.get(b).push(a);
  }
  const seen=new Set(),loops=[];
  // Only closed, unbranched contours are safe to triangulate.
  for(const a of graph.keys()){
    if(seen.has(a))continue;
    const component=[],stack=[a];seen.add(a);
    while(stack.length){
      const b=stack.pop();component.push(b);
      for(const q of graph.get(b))if(!seen.has(q)){seen.add(q);stack.push(q);}
    }
    if(component.length<3||component.some(i=>graph.get(i).length!==2))continue;
    const loop=[];let prev=-1,cur=a;
    do{
      loop.push(points[cur]);const next=graph.get(cur).find(i=>i!==prev);
      prev=cur;cur=next;
    }while(cur!==a&&loop.length<=component.length);
    if(cur===a&&loop.length===component.length&&Math.abs(THREE.ShapeUtils.area(loop))>eps*eps)loops.push(loop);
  }
  const contains=(poly,p)=>{
    let inside=false;
    for(let i=0,j=poly.length-1;i<poly.length;j=i++){
      const a=poly[i],b=poly[j];
      if((a.y>p.y)!==(b.y>p.y)&&p.x<(b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x)inside=!inside;
    }
    return inside;
  };
  const rings=loops.map(loop=>({loop,area:Math.abs(THREE.ShapeUtils.area(loop)),parent:-1,depth:0})).sort((a,b)=>b.area-a.area);
  for(let i=0;i<rings.length;i++){
    for(let j=i-1;j>=0;j--)if(rings[i].loop.every(p=>contains(rings[j].loop,p))){
      rings[i].parent=j;rings[i].depth=rings[j].depth+1;break;
    }
  }
  const triangles=[],lines=[];
  const push=(arr,p)=>{
    arr.push(origin.x+u.x*p.x+v.x*p.y-n.x*eps,
      origin.y+u.y*p.x+v.y*p.y-n.y*eps,origin.z+u.z*p.x+v.z*p.y-n.z*eps);
  };
  for(let i=0;i<rings.length;i++){
    if(rings[i].depth%2)continue;
    const outer=rings[i].loop,holes=rings.filter(r=>r.parent===i).map(r=>r.loop),vertices=outer.concat(...holes);
    for(const tri of THREE.ShapeUtils.triangulateShape(outer,holes))for(const k of tri)push(triangles,vertices[k]);
  }
  for(const [a,b] of new Map([...solid,...sheet]).values()){push(lines,points[a]);push(lines,points[b]);}
  return {triangles,lines};
}

// Cut faces are solid drawing surfaces even when the parent is transparent.
// Blending them against the remaining geometry makes the cut read as an X-ray.
export function hatchedSectionMaterial(color){
  const m=new THREE.MeshBasicMaterial({color,side:THREE.DoubleSide,toneMapped:false,
    transparent:false,opacity:1,depthTest:true,depthWrite:true,polygonOffset:true,polygonOffsetFactor:-1,polygonOffsetUnits:-2});
  m.onBeforeCompile=shader=>{
    shader.fragmentShader=shader.fragmentShader.replace("#include <color_fragment>",`#include <color_fragment>
      float hatch = 1.0 - smoothstep(0.65, 1.35, abs(mod(gl_FragCoord.x + gl_FragCoord.y, 9.0) - 4.5));
      diffuseColor.rgb = mix(diffuseColor.rgb * 0.92, diffuseColor.rgb * 0.30, hatch);
    `);
  };
  m.customProgramCacheKey=()=>"section-hatch-v1";
  return m;
}

// Cut reconstructed native Yee cells directly: owner boundaries are not
// necessarily closed surface groups, so independent contour filling would
// lose material interfaces or invent holes. Each cell contributes at most
// one convex polygon. No interior grid edges are drawn on the cap.
export function pecCellSection(positions,corners,plane,frame){
  const {n,u,v,eps}=frame,triangles=[];
  const edges=[[0,1],[2,3],[4,5],[6,7],[0,2],[1,3],[4,6],[5,7],[0,4],[1,5],[2,6],[3,7]];
  for(let i=0;i<corners.length;i+=2){
    const a=3*corners[i],b=3*corners[i+1];
    const x=positions[a],y=positions[a+1],z=positions[a+2];
    const dx=positions[b]-x,dy=positions[b+1]-y,dz=positions[b+2]-z;
    const d0=n.x*x+n.y*y+n.z*z+plane.constant;
    const sx=n.x*dx,sy=n.y*dy,sz=n.z*dz;
    const min=d0+Math.min(0,sx)+Math.min(0,sy)+Math.min(0,sz);
    const max=d0+Math.max(0,sx)+Math.max(0,sy)+Math.max(0,sz);
    // On a grid-aligned cut choose the retained cell, not both neighbors.
    if(min>eps||max<=eps)continue;
    const p=Array.from({length:8},(_,k)=>new THREE.Vector3(x+(k&1?dx:0),y+(k&2?dy:0),z+(k&4?dz:0)));
    const d=p.map(q=>{const t=plane.distanceToPoint(q);return Math.abs(t)<=eps?0:t;});
    const hits=[];
    const add=q=>{if(!hits.some(r=>r.distanceToSquared(q)<=eps*eps))hits.push(q);};
    for(const [j,k] of edges){
      if(d[j]===0)add(p[j]);
      if(d[k]===0)add(p[k]);
      if(d[j]*d[k]<0)add(p[j].clone().lerp(p[k],d[j]/(d[j]-d[k])));
    }
    if(hits.length<3)continue;
    const center=hits.reduce((c,q)=>c.add(q),new THREE.Vector3()).multiplyScalar(1/hits.length);
    const angle=q=>{const t=q.clone().sub(center);return Math.atan2(t.dot(v),t.dot(u));};
    hits.sort((a,b)=>angle(a)-angle(b));
    const push=q=>triangles.push(q.x-n.x*eps,q.y-n.y*eps,q.z-n.z*eps);
    for(let j=1;j+1<hits.length;j++){push(hits[0]);push(hits[j]);push(hits[j+1]);}
  }
  return triangles;
}
