import assert from "node:assert/strict";
import {portReliability, assessEfficiency} from "../js/sim/port-reliability.js";
import {lumpedPort, parseProbe} from "../../openems/openems-post.js";
const f=100e6, dt=1e-10, freq=[f];
function run(tail, solver={timestep_s:dt,excitation_timesteps:200}){
  let ut="",it="";
  for(let n=0;n<1000;n++){
    const t=n*dt, v=Math.sin(2*Math.PI*f*t)*(t<2e-8?1:t>9e-8?tail:0);
    ut+=t+" "+v+"\n"; it+=t+" "+v/50+"\n";
  }
  const full=lumpedPort(ut,it,freq,50);
  return portReliability(parseProbe(ut),parseProbe(it),full,freq,50,solver);
}
assert.deepEqual(run(0).reliable,[true]);
assert.deepEqual(run(5).reliable,[false]);
assert.deepEqual(run(0,{}).reliable,[null]);
assert.deepEqual(run(0,{timestep_s:dt,excitation_timesteps:950}).reliable,[false]);
assert.deepEqual(assessEfficiency(1.029,true,true,true,false),{eta:1,valid:true,normalized:true});
assert.deepEqual(assessEfficiency(1.029,false,true,true,false),{eta:1.029,valid:false,normalized:false});
assert.deepEqual(assessEfficiency(1.029,true,false,true,false),{eta:1.029,valid:false,normalized:false});
assert.deepEqual(assessEfficiency(.65,true,true,true,false),{eta:.65,valid:false,normalized:false});
console.log("Port temporal sensitivity: PASS");
