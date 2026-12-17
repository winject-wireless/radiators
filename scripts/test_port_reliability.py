"""Synthetic trace tests for the post-processing sensitivity estimator."""
import sys
from pathlib import Path
from types import SimpleNamespace
import unittest
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "antennas"))
from port_reliability import port_reliability, assess_efficiency

class ReliabilityTests(unittest.TestCase):
    def fixture(self, tail_scale=0, kind="lumped"):
        t = np.arange(1000) * 1e-10
        f = 100e6
        v = np.sin(2*np.pi*f*t) * np.where(t<2e-8,1, np.where(t>9e-8,tail_scale,0))
        i = v/50
        def spectrum(x): return np.array([2e-10*np.sum(x*np.exp(-2j*np.pi*f*t))])
        udata=SimpleNamespace(ui_time=[t],ui_val=[v])
        idata=SimpleNamespace(ui_time=[t],ui_val=[i])
        if kind=="coaxial":
            udata=SimpleNamespace(ui_time=[t,t,t],ui_val=[v*3,v,v*7])
            idata=SimpleNamespace(ui_time=[t,t],ui_val=[i*.5,i*1.5])
        port=SimpleNamespace(u_data=udata,i_data=idata,uf_tot=spectrum(v),if_tot=spectrum(i),Z_ref=50)
        return port_reliability(port,[f],{"timestep_s":1e-10,"excitation_timesteps":200},kind)

    def test_stable_and_unstable(self):
        for kind in ("lumped","coaxial"):
            self.assertEqual(self.fixture(kind=kind)["reliable"],[True])
            self.assertEqual(self.fixture(5,kind)["reliable"],[False])
    def test_unknown(self):
        self.assertEqual(port_reliability(None,[1],{},"lumped")["reliable"],[None])
    def test_normalization(self):
        self.assertEqual(assess_efficiency(1.029,True,True,True,False),(1.0,True,True))
        self.assertEqual(assess_efficiency(1.029,False,True,True,False),(1.029,False,False))
        self.assertEqual(assess_efficiency(1.029,True,False,True,False),(1.029,False,False))
        self.assertEqual(assess_efficiency(.65,True,True,True,False),(.65,False,False))

if __name__=="__main__": unittest.main()
