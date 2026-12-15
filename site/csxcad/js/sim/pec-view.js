// Decode the pinned openEMS native PEC_dump.vtp (inline zlib VTK PolyData).
// No CAD rasterization: points and connectivity come directly from the operator.
const MAX_BYTES=128*1024*1024;
const assert=(ok,msg)=>{if(!ok)throw Error("PEC dump: "+msg);};
function bytes64(s){return Uint8Array.from(atob(s),c=>c.charCodeAt(0));}
export async function decodeVTKArray(source, little=true){
  const s=source.replace(/\s/g,"");
  assert(s.length>=16,"truncated compressed header");
  const initial=new DataView(bytes64(s.slice(0,16)).buffer);
  const n=initial.getUint32(0,little), block=initial.getUint32(4,little), last=initial.getUint32(8,little);
  assert(block>0&&block<=MAX_BYTES&&n<=MAX_BYTES/4&&last<=block&&(!n||last>0),"invalid block header");
  const size=n?(n-1)*block+last:0;
  assert(size<=MAX_BYTES,"array exceeds preview memory limit");
  const chars=4*Math.ceil((3+n)*4/3);
  const header=bytes64(s.slice(0,chars));
  assert(header.length===(3+n)*4,"invalid compressed header length");
  const view=new DataView(header.buffer), compressed=bytes64(s.slice(chars));
  const out=new Uint8Array(size);
  let pos=0;
  for(let i=0;i<n;i++){
    const len=view.getUint32((3+i)*4,little), expected=i===n-1?last:block;
    assert(len>0&&pos+len<=compressed.length,"truncated compressed block");
    const reader=new Blob([compressed.subarray(pos,pos+len)]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    let written=0;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        assert(written+value.length<=expected,"oversized decompressed block");
        out.set(value,i*block+written);written+=value.length;
      }
    }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    assert(written===expected,"incorrect decompressed block size");pos+=len;
  }
  assert(pos===compressed.length,"unexpected trailing compressed data");
  return out;
}
export function unpackPEC(points, connectivity, offsets, pointCount, lineCount, little=true, scale=1000){
  assert(Number.isSafeInteger(pointCount)&&pointCount>=0&&Number.isSafeInteger(lineCount)&&lineCount>=0,"invalid counts");
  assert(points.byteLength===pointCount*12&&connectivity.byteLength===lineCount*16&&offsets.byteLength===lineCount*8,"array size does not match VTP counts");
  const pv=new DataView(points.buffer,points.byteOffset,points.byteLength);
  const cv=new DataView(connectivity.buffer,connectivity.byteOffset,connectivity.byteLength);
  const ov=new DataView(offsets.buffer,offsets.byteOffset,offsets.byteLength);
  const positions=new Float32Array(pointCount*3),indices=new Uint32Array(lineCount*2);
  for(let i=0;i<positions.length;i++){
    const x=pv.getFloat32(i*4,little)*scale;assert(Number.isFinite(x),"invalid point");positions[i]=x;
  }
  for(let i=0;i<lineCount;i++){
    assert(ov.getBigInt64(i*8,little)===BigInt(2*(i+1)),"expected two-point PEC edges");
    for(let j=0;j<2;j++){
      const x=cv.getBigInt64((i*2+j)*8,little);
      assert(x>=0n&&x<BigInt(pointCount),"invalid edge index");indices[2*i+j]=Number(x);
    }
  }
  return {positions,indices,pointCount,lineCount};
}
export async function decodePEC(data){
  assert(data.byteLength<=MAX_BYTES,"file exceeds preview memory limit");
  const doc=new DOMParser().parseFromString(new TextDecoder().decode(data),"application/xml");
  const root=doc.documentElement,piece=root.querySelector("PolyData > Piece");
  assert(root.tagName==="VTKFile"&&root.getAttribute("type")==="PolyData"&&piece,"invalid VTP");
  assert(root.getAttribute("compressor")==="vtkZLibDataCompressor"&&root.getAttribute("header_type")==="UInt32","unsupported VTP encoding");
  const order=root.getAttribute("byte_order");assert(["LittleEndian","BigEndian"].includes(order),"invalid byte order");
  const little=order==="LittleEndian";
  const read=async(selector,type)=>{
    const a=piece.querySelector(selector);
    assert(a&&a.getAttribute("type")===type&&a.getAttribute("format")==="binary","missing or unsupported "+selector);
    return decodeVTKArray(a.textContent,little);
  };
  const p=await read("Points > DataArray","Float32");
  const c=await read('Lines > DataArray[Name="connectivity"]',"Int64");
  const o=await read('Lines > DataArray[Name="offsets"]',"Int64");
  // openEMS DumpPEC2File multiplies the mesh coordinates by GetGridDelta()
  // in the pinned default build; the editor uses mm, the dump uses metres.
  return unpackPEC(p,c,o,Number(piece.getAttribute("NumberOfPoints")),Number(piece.getAttribute("NumberOfLines")),little);
}

// Reconstruct complete cells from the native Yee-edge graph. Closed faces
// without a complete cell remain sheets; isolated edges remain wires.
// This is a conservative visualization, not a native material-volume dump.
export function buildPECVolume({positions,indices,pointCount}){
  const next=new Int32Array(pointCount*3).fill(-1);
  const prev=new Int32Array(pointCount*3).fill(-1);
  for(let i=0;i<indices.length;i+=2){
    let a=indices[i],b=indices[i+1],axis=-1;
    for(let d=0;d<3;d++)if(positions[3*a+d]!==positions[3*b+d]){
      assert(axis===-1,"non-axis-aligned PEC edge");axis=d;
    }
    assert(axis!==-1,"collapsed PEC edge");
    if(positions[3*a+axis]>positions[3*b+axis])[a,b]=[b,a];
    assert((next[3*a+axis]===-1||next[3*a+axis]===b)&&(prev[3*b+axis]===-1||prev[3*b+axis]===a),"ambiguous PEC adjacency");
    next[3*a+axis]=b;prev[3*b+axis]=a;
  }
  const face=(v,a,b)=>{
    if(v<0)return null;
    const u=next[3*v+a],w=next[3*v+b];
    if(u<0||w<0)return null;
    const uv=next[3*u+b];
    return uv>=0&&uv===next[3*w+a]?[v,u,uv,w]:null;
  };
  const pairs=[[0,1,2],[1,2,0],[2,0,1]];
  const cells=new Uint8Array(pointCount);
  let cellCount=0;
  const cellCorners=[];
  // Verify the 12 edges via six faces and shared corners.
  for(let v=0;v<pointCount;v++){
    const x=next[3*v],y=next[3*v+1],z=next[3*v+2];
    if(x<0||y<0||z<0)continue;
    const xy=face(v,0,1),yz=face(v,1,2),zx=face(v,2,0);
    if(!xy||!yz||!zx)continue;
    const fx=face(x,1,2),fy=face(y,2,0),fz=face(z,0,1);
    if(fx&&fy&&fz&&fx[1]===xy[2]&&fx[3]===zx[2]&&fy[1]===yz[2]&&fy[3]===xy[2]&&fz[1]===zx[2]&&fz[3]===yz[2]&&fx[2]===fy[2]&&fx[2]===fz[2]){
      cells[v]=1;cellCount++;
      assert(cellCorners.length+2<=MAX_BYTES/4,"cell list exceeds preview memory limit");
      cellCorners.push(v,fx[2]);
    }
  }
  // Skip internal faces and edges, but preserve exposed sheets and wires.
  const flags=new Uint8Array(pointCount*3);
  const triangles=[],wire=[],sectionSheets=[];
  let faceCount=0,sheetCount=0;
  for(let v=0;v<pointCount;v++)for(const [a,b,n] of pairs){
    const q=face(v,a,b);
    if(!q)continue;
    const [i,j,k,l]=q,edges=[3*i+a,3*i+b,3*j+b,3*l+a];
    const positive=!!cells[v],negative=!!cells[prev[3*v+n]];
    const interior=positive&&negative;
    for(const e of edges)flags[e]|=interior?1:3;
    if(interior)continue;
    assert(triangles.length+6<=MAX_BYTES/4,"surface exceeds preview memory limit");
    const sheet=!positive&&!negative;
    sectionSheets.push(sheet?1:0,sheet?1:0);
    if(positive)triangles.push(i,k,j,i,l,k);
    else triangles.push(i,j,k,i,k,l);
    faceCount++;
    if(!positive&&!negative)sheetCount++;
  }
  let wireCount=0;
  for(let v=0;v<pointCount;v++)for(let d=0;d<3;d++){
    const i=3*v+d,b=next[i];
    if(b<0||flags[i]===1)continue;
    assert(wire.length+2<=MAX_BYTES/4,"wire mesh exceeds preview memory limit");
    wire.push(v,b);
    if(!flags[i])wireCount++;
  }
  return {triangles:Uint32Array.from(triangles),wire:Uint32Array.from(wire),sectionSheets:Uint8Array.from(sectionSheets),cellCorners:Uint32Array.from(cellCorners),cellCount,faceCount,sheetCount,wireCount};
}
