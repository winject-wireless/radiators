"""Native diagnostic adapter regression tests (NumPy, h5py)."""
import base64
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock
import numpy as np
import h5py

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"antennas"))
from v2_diagnostics import prepare, install, collect, read_dump
from v2_validation import keep_field_data_requested, remove_field_data


class DiagnosticTests(unittest.TestCase):
    def test_field_data_is_removed_after_post_processing(self):
        with tempfile.TemporaryDirectory() as d:
            out=Path(d)
            (out/"result.json").write_text("{}")
            fdtd=out/"fdtd"
            fdtd.mkdir()
            (fdtd/"nf2ff_E_0.h5").write_bytes(b"x"*1000)
            (fdtd/"nf2ff_H_0.h5").write_bytes(b"x"*2000)
            (fdtd/"port_ut_1").write_bytes(b"x"*10)
            self.assertEqual(remove_field_data(fdtd),3010)
            self.assertFalse(fdtd.exists())
            self.assertTrue((out/"result.json").is_file(),"the results stay")
            self.assertIsNone(remove_field_data(fdtd),"already gone: nothing was removed")
            link=out/"link"
            link.symlink_to(out)
            self.assertIsNone(remove_field_data(link),"a symlink is never followed")
            self.assertTrue((out/"result.json").is_file())

    def test_field_data_is_removed_when_the_run_fails(self):
        import simulate_v2
        from unittest.mock import patch
        def solver_fails(config,resultdir,started):
            started.append(True)   # the solver was about to run
            raise RuntimeError("solver failed")
        def setup_fails(config,resultdir,started):
            raise ValueError("bad config")   # before the solver started
        def dumps(path):
            path.mkdir(exist_ok=True)
            (path/"nf2ff_E_0.h5").write_bytes(b"x"*100)
        with tempfile.TemporaryDirectory() as d:
            out=Path(d)
            dumps(out/"fdtd")
            with patch.object(simulate_v2,"_output_data",side_effect=solver_fails):
                with self.assertRaisesRegex(RuntimeError,"solver failed"):
                    simulate_v2.output_data({},out)
            self.assertFalse((out/"fdtd").exists(),"a failed run does not leave its dumps behind")
            dumps(out/"fdtd")
            with patch.object(simulate_v2,"_output_data",side_effect=solver_fails):
                with self.assertRaises(RuntimeError):
                    simulate_v2.output_data({},out,keep_field_data=True)
            self.assertTrue((out/"fdtd/nf2ff_E_0.h5").is_file(),"--keep-field-data keeps them on failure too")
            # A setup error leaves an earlier run's kept dumps alone and still surfaces.
            with patch.object(simulate_v2,"_output_data",side_effect=setup_fails):
                with self.assertRaisesRegex(ValueError,"bad config"):
                    simulate_v2.output_data({},out)
            self.assertTrue((out/"fdtd/nf2ff_E_0.h5").is_file(),"a run that never started does not touch earlier dumps")
            # A failing cleanup never replaces the real error.
            with (patch.object(simulate_v2,"_output_data",side_effect=solver_fails),
                  patch.object(simulate_v2,"finish_field_data",side_effect=OSError("disk"))):
                with self.assertRaisesRegex(RuntimeError,"solver failed"):
                    simulate_v2.output_data({},out)

    def test_keep_field_data_precedence(self):
        self.assertFalse(keep_field_data_requested(None,{}))
        self.assertTrue(keep_field_data_requested(None,{"RADIATORS_KEEP_FIELD_DATA":"1"}))
        self.assertTrue(keep_field_data_requested(None,{"RADIATORS_KEEP_FIELD_DATA":"True"}))
        self.assertFalse(keep_field_data_requested(None,{"RADIATORS_KEEP_FIELD_DATA":"0"}))
        self.assertTrue(keep_field_data_requested(True,{}),"the flag keeps them")
        self.assertFalse(keep_field_data_requested(False,{"RADIATORS_KEEP_FIELD_DATA":"1"}),"an explicit choice wins over the environment")

    def test_passive_current_transform_and_install(self):
        cfg={"probes":[{"name":"reflector","type":"current","start":[-4,-4,0],
                        "stop":[4,4,0],"direction":"z",
                        "transform":{"translate":[0,-18,5]}}]}
        p=prepare(cfg,np.array([-100]*3),np.array([100]*3))
        self.assertEqual(p[0]["start"],[-4,-22,5])
        self.assertEqual(p[0]["stop"],[4,-14,5])
        csx=Mock()
        install(csx,p)
        csx.AddProbe.assert_called_once_with("diag_000",1,norm_dir=2)
        csx.AddProbe.return_value.AddBox.assert_called_once_with([-4,-22,5],[4,-14,5])
        csx.AddExcitation.assert_not_called()

    def test_bad_plane_and_disabled(self):
        domain=np.array([-100]*3),np.array([100]*3)
        p={"name":"bad","type":"current","start":[0,0,0],"stop":[1,1,1]}
        with self.assertRaises(ValueError): prepare({"probes":[p]},*domain)
        self.assertEqual(prepare({"probes":[dict(p,enabled=False)]},*domain),[])

    def test_probe_samples_and_snapped_geometry(self):
        p=prepare({"probes":[{"name":"I","type":"current","start":[-5,-5,0],
                    "stop":[5,5,0],"direction":"-z"}]},np.array([-100]*3),np.array([100]*3))
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            (root/"diag_000").write_text("% start-coordinates: (-0.004,-0.004,0.001) m\n% stop-coordinates: (0.004,0.004,0.001) m\n0 1\n1e-9 -2\n")
            result=collect(root,p)[0]
            self.assertNotIn("warning",result)
            self.assertEqual(result["sample_start"],[-4,-4,1])
            self.assertEqual(result["values"],[[-1],[2]])

    def test_legacy_and_new_hdf5_axis_order(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"dump.h5"
            for legacy in (False,True):
                with h5py.File(path,"w") as f:
                    f.attrs["openEMS_HDF5_version"]=0.2 if legacy else 0.3
                    for k,v in zip("xyz",([0,.001],[.002],[.003,.004,.005])):
                        f.create_dataset("Mesh/"+k,data=v)
                    arr=np.arange(18).reshape((3,2,1,3))
                    if legacy: arr=arr.transpose(0,3,2,1)
                    ds=f.create_dataset("FieldData/TD/000001",data=arr)
                    ds.attrs["time"]=1e-9
                record,n=read_dump(path,"td",1000)
                self.assertEqual(record["axes_mm"],[[0,1],[2],[3,4,5]])
                self.assertEqual(n,18)
                got=np.frombuffer(base64.b64decode(record["frames_f32"]),dtype="<f4").reshape(6,3)
                np.testing.assert_array_equal(got,np.arange(18).reshape(3,6).T)
                with self.assertRaises(ValueError): read_dump(path,"td",1)

if __name__=="__main__":
    unittest.main()
