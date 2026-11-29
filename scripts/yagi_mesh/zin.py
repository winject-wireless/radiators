import json,sys,numpy as np
for d in sys.argv[1:]:
    try: r=json.load(open(d+'/result.json'))
    except Exception as e: print(d,'no result',e); continue
    imp=r.get('impedance') or r.get('input_impedance')
    f=np.array(r['s11']['frequency_hz'])
    if isinstance(imp,dict):
        re=np.array(imp.get('real_ohm')); im=np.array(imp.get('imag_ohm'))
    else: print(d,'keys',list(r)); continue
    i=np.argmin(abs(f-2.45e9)); s=r.get('diagnostics',{}).get('solver',{})
    print(f"{d}: Z(2.45GHz) = {re[i]:.2f} {im[i]:+.2f}j  ts={s.get('executed_timesteps')} end={s.get('final_energy_db')} warn={len(r.get('solver_warnings',[]))}")
