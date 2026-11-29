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
