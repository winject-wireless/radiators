// CAD-only priority resolution. The input tessellations and solver model
// are immutable; only the returned display triangles may be replaced.
import { tessellate } from "./geometry.js";

let kernel=null, loading=null;
export function initCadCSG(){
  if(!loading)loading=import("../vendor/manifold/manifold.js")
    .then(async ({default:Module})=>{
      const m=await Module({locateFile:name=>new URL("../vendor/manifold/"+name,import.meta.url).href});
      m.setup();kernel=m;return true;
    }).catch(error=>{console.warn("CAD Boolean engine unavailable:",error);return false;});
  return loading;
}

function bounds(t){
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  for(let i=0;i<t.positions.length;i++){
    const j=i%3,x=t.positions[i];lo[j]=Math.min(lo[j],x);hi[j]=Math.max(hi[j],x);
  }
  return {lo,hi};
}
const overlap=(a,b)=>a.lo.every((x,i)=>Math.min(a.hi[i],b.hi[i])>Math.max(x,b.lo[i]));

// Weld exact coincident vertices, then remove collapsed triangles. Keep
// original winding (including inward-wound cavity faces).
function toSolid(t){
  const vertices=[],map=new Map(),remap=new Uint32Array(t.positions.length/3);
  for(let i=0;i<remap.length;i++){
    const p=t.positions.subarray(3*i,3*i+3),key=p.join(",");
    let n=map.get(key);
    if(n===undefined){n=vertices.length/3;map.set(key,n);vertices.push(...p);}
    remap[i]=n;
  }
  const indices=[];
  for(let i=0;i<t.indices.length;i+=3){
    const a=remap[t.indices[i]],b=remap[t.indices[i+1]],c=remap[t.indices[i+2]];
    if(a!==b&&b!==c&&a!==c)indices.push(a,b,c);
  }
  const mesh=new kernel.Mesh({numProp:3,vertProperties:Float32Array.from(vertices),triVerts:Uint32Array.from(indices)});
  return kernel.Manifold.ofMesh(mesh);
}

export class CadPriorityCache {
  constructor(){this.entries=new Map();this.rebuilds=0;}
  resolve(parts){
    const keys=parts.map(p=>JSON.stringify(p));
    const items=parts.map((part,i)=>{
      const key=keys[i],cached=this.entries.get(key);
      let raw=cached?.raw,error;
      if(!raw)try{raw=tessellate(part);}catch(e){error=e.message;}
      return {part,key,raw,error,priority:Number(part.priority??10),bounds:raw?bounds(raw):null};
    });
    const next=new Map(),solids=new Map();
    const getSolid=item=>{
      if(!solids.has(item.key))solids.set(item.key,toSolid(item.raw));
      return solids.get(item.key);
    };
    try{
      for(const item of items){
        if(!item.raw)continue;
        const cutters=item.raw.flat?[]:items.filter(b=>b.raw&&!b.raw.flat&&b.priority>item.priority&&overlap(item.bounds,b.bounds));
        cutters.sort((a,b)=>b.priority-a.priority);
        const signature=JSON.stringify(cutters.map(c=>c.key));
        const old=this.entries.get(item.key);
        if(old?.signature===signature){next.set(item.key,old);continue;}
        let display=item.raw,resolved=false,error=null;
        if(cutters.length){
          if(!kernel)error="CAD Boolean engine unavailable";
          else{
            let result=null;
            try{
              const base=getSolid(item);
              result=kernel.Manifold.difference([base,...cutters.map(getSolid)]);
              const mesh=result.getMesh();
              display={positions:new Float32Array(mesh.vertProperties),indices:new Uint32Array(mesh.triVerts),flat:false};
              resolved=true;this.rebuilds++;
            }catch(e){error="CAD priority subtraction failed: "+(e.message||String(e));}
            finally{result?.delete();}
          }
        }
        next.set(item.key,{raw:item.raw,display,resolved,error,signature});
      }
    }finally{for(const solid of solids.values())solid.delete();}
    this.entries=next;
    return new Map(items.map(i=>[i.part,i.raw?next.get(i.key):{error:i.error}]));
  }
}
