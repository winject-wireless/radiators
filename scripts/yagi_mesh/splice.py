"""splice.py out.json rule  -- X lines = 3 mm grid, with chosen segments from the 2.5 mm grid.
Segments are cut at lines both grids share. rule(lo,hi)->True takes 2.5 lines in [lo,hi]."""
import json,sys
A=json.load(open('m3/lines.json'))['x'];B=json.load(open('m2.5/lines.json'))['x']
def r(v): return round(v,6)
common=sorted(set(map(r,A))&set(map(r,B)))
def splice(take):
    out=[]
    for lo,hi in zip(common,common[1:]):
        src=B if take(lo,hi) else A
        out+= [v for v in src if lo<=r(v)<hi]
    out+=[v for v in A if r(v)>=common[-1]]
    if r(A[0])<common[0]: out=[v for v in A if r(v)<common[0]]+out
    return sorted(set(out))
rods=[24*i for i in range(15)]+[396]
in_rod=lambda lo,hi: any(c-4<=lo and hi<=c+4 for c in rods)
near_loop=lambda lo,hi: 340<=lo and hi<=392
sets={
 'ov_x_rodcols': lambda lo,hi: in_rod(lo,hi),                      # only the columns inside the rods
 'ov_x_loop':    lambda lo,hi: near_loop(lo,hi),                   # only between last director and reflector
 'ov_x_gaps':    lambda lo,hi: not in_rod(lo,hi) and not near_loop(lo,hi) and -32<lo and hi<408,  # director gaps
 'ov_x_outside': lambda lo,hi: lo<=-32 or hi>=408 if not in_rod(lo,hi) else False,  # air outside antenna
}
for name,f in sets.items():
    L=splice(f); json.dump({'x':L},open(name+'.json','w'))
    print(name,len(L)-1,'cells; rod0',[round(v,3) for v in L if -5<=v<=5])
