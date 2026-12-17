// Compare full spectra with spectra excluding the last 10% of post-excitation samples.
const POWER_TOLERANCE = 0.10, S11_TOLERANCE = 0.01, TAIL_FRACTION = 0.10;
function tail(probe, f, cutoff) {
  const {t, v} = probe, dt = t[1] - t[0];
  if (!(dt > 0) || !Number.isFinite(dt) || t.length !== v.length) throw Error("Invalid probe samples");
  let start = t.length - 1;
  while (start >= 0 && t[start] > cutoff) start--;
  if (start === t.length - 1) throw Error("No samples in truncated interval");
  let re = 0, im = 0;
  for (let n = start + 1; n < t.length; n++) {
    const a = -2 * Math.PI * f * t[n];
    re += v[n] * Math.cos(a); im += v[n] * Math.sin(a);
  }
  return [2 * dt * re, 2 * dt * im];
}
const finite = x => Number.isFinite(x) ? x : null;
function gamma(ur, ui, ir, ii, z) {
  const a = ur - z * ir, b = ui - z * ii, c = ur + z * ir, d = ui + z * ii, q = c*c+d*d;
  return [(a*c+b*d)/q, (b*c-a*d)/q];
}
export function portReliability(u, i, full, frequencies, z, solver) {
  frequencies=Array.from(frequencies);
  const r = {frequency_hz: [...frequencies], method: "post_excitation_tail_10_percent",
    tail_fraction: TAIL_FRACTION, minimum_observed_post_excitation_cycles: 1, accepted_power_relative_tolerance: POWER_TOLERANCE,
    s11_absolute_tolerance: S11_TOLERANCE, accepted_power_relative_error: frequencies.map(()=>null),
    s11_complex_absolute_error: frequencies.map(()=>null), reliable: frequencies.map(()=>null)};
  try {
    const end = solver.timestep_s * solver.excitation_timesteps;
    const last = Math.min(u.t[u.t.length-1], i.t[i.t.length-1]);
    if (!(end > 0 && last > end)) throw Error("No complete post-excitation window");
    const cutoff = last - TAIL_FRACTION * (last-end);
    r.cutoff_time_s = cutoff;
    frequencies.forEach((f,k) => {
      const [du,dv] = tail(u,f,cutoff), [di,dj] = tail(i,f,cutoff);
      const ur=full.ufTot.re[k]-du, ui=full.ufTot.im[k]-dv;
      const ir=full.ifTot.re[k]-di, ii=full.ifTot.im[k]-dj;
      const p=full.pAcc[k], pt=0.5*(ur*ir+ui*ii);
      const [gr,gi]=gamma(ur,ui,ir,ii,z);
      const pe=Math.abs(p-pt)/Math.abs(p), ge=Math.hypot(gr-full.s11.re[k],gi-full.s11.im[k]);
      r.accepted_power_relative_error[k]=finite(pe);
      r.s11_complex_absolute_error[k]=finite(ge);
      r.reliable[k]=Number.isFinite(pe)&&Number.isFinite(ge)&&p>0&&pt>0&&
        Math.hypot(full.s11.re[k],full.s11.im[k])<=1+1e-9&&pe<=POWER_TOLERANCE&&ge<=S11_TOLERANCE&&f>0&&(last-end)*f>=1;
    });
  } catch(e) { r.unavailable_reason=String(e.message || e); }
  return r;
}
export function reliabilityWarning(r) {
  const bad=r.reliable.filter(x=>x===false).length, unknown=r.reliable.filter(x=>x===null).length;
  return bad||unknown ? "Port temporal reliability: "+bad+" of "+r.reliable.length+" frequency samples unstable, "+unknown+" unavailable (tail-window sensitivity, not an error bound)." : null;
}
export function assessEfficiency(raw,reliable,lossless,radiationValid,balanceValid) {
  if (!Number.isFinite(raw)||raw<=0||!radiationValid||reliable!==true) return {eta:raw,valid:false,normalized:false};
  if (lossless&&Math.abs(raw-1)<=0.05+1e-12) return {eta:1,valid:true,normalized:true};
  return {eta:raw,valid:balanceValid===true&&raw<=1,normalized:false};
}
