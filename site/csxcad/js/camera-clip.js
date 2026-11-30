// View-space depth of an axis-aligned bounding box. Forward must be unit length.
// Positive depth is in front of the eye.
export function cameraDepthRange(position,forward,min,max){
  let lo=0,hi=0;
  for(let i=0;i<3;i++){
    const a=(min[i]-position[i])*forward[i],b=(max[i]-position[i])*forward[i];
    lo+=Math.min(a,b);hi+=Math.max(a,b);
  }
  return [lo,hi];
}

// Keep the complete visible scene in front of the near plane. In perspective,
// trade dolly for lens zoom when the virtual eye would enter the scene.
// The scale at the orbit target stays constant: distance / zoom is invariant.
export function cameraClipPlan({position,forward,min,max,distance,zoom,orthographic}){
  const [lo,hi]=cameraDepthRange(position,forward,min,max);
  const span=Math.max(1,Math.hypot(...max.map((x,i)=>x-min[i])));
  const pad=Math.max(1e-3,span*0.002);
  const virtual=Math.max(1e-6,distance/(orthographic?1:zoom));
  const safe=distance-lo+2*pad;
  const nextDistance=orthographic?Math.max(distance,safe):Math.max(virtual,safe);
  const shift=nextDistance-distance;
  const near=Math.max(1e-5,lo+shift-pad);
  const far=Math.max(near+pad,hi+shift+pad);
  return {shift,near,far,zoom:orthographic?zoom:nextDistance/virtual};
}
