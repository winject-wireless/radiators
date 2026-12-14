"""Offline API tests: no Docker, network access outside loopback or openEMS required."""
import copy
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from unittest.mock import patch

from launch_remote_runner import apply_cli_overrides, load_config, save_config, server_command
from remote_runner import Handler, RadiatorsHTTPServer, Runner, failure_reason, validate

TOKEN = "a" * 32
ORIGIN = "https://editor.example"
ID = "1" * 32
CONFIG = {"schema_version": 2, "units": "mm", "name": "test",
          "geometry": [{"name":"d", "shape":"box"}],
          "solver":{"resources":{"cpus":2,"memory_gib":1}},
          "mesh":{"max_cells":1000}}


class RemoteTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.args = SimpleNamespace(max_cpus=4,max_cells=10000,
            max_timesteps=100000,retain=2,token=TOKEN,origin=[ORIGIN],timeout=0)
        self.runner = Runner(self.args, [], Path(self.temp.name))

    def test_demo_mode_needs_no_token_but_keeps_the_origin_check(self):
        args=SimpleNamespace(**{**vars(self.args),"demo":True})
        runner=Runner(args,[],Path(tempfile.mkdtemp(dir=self.temp.name)))
        http=RadiatorsHTTPServer(("127.0.0.1",0),Handler)
        http.runner=runner
        threading.Thread(target=http.serve_forever,daemon=True).start()
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        base="http://127.0.0.1:"+str(http.server_port)
        with urlopen(Request(base+"/v1/health",headers={"Origin":ORIGIN}),timeout=3) as r:
            health=json.load(r)
        self.assertIs(health["demo"],True)
        self.assertEqual(health["api_version"],1)
        self.assertIs(health["pec_preview"],True)
        with urlopen(Request(base+"/v1/health",headers={"Authorization":"Bearer whatever","Origin":ORIGIN}),timeout=3) as r:
            self.assertIs(json.load(r)["demo"],True)   # a token is ignored, not checked
        with self.assertRaises(HTTPError) as e:
            urlopen(Request(base+"/v1/health",headers={"Origin":"https://wrong.example"}),timeout=3)
        self.assertEqual(json.load(e.exception)["error"],"Origin not allowed by runner")
        # Without --demo the same token-less request is still refused.
        plain=RadiatorsHTTPServer(("127.0.0.1",0),Handler)
        plain.runner=self.runner
        threading.Thread(target=plain.serve_forever,daemon=True).start()
        self.addCleanup(plain.server_close)
        self.addCleanup(plain.shutdown)
        with self.assertRaises(HTTPError) as e:
            urlopen(Request("http://127.0.0.1:"+str(plain.server_port)+"/v1/health",headers={"Origin":ORIGIN}),timeout=3)
        self.assertEqual(e.exception.code,403)
        self.assertIn("Authorization header missing",json.load(e.exception)["error"])

    def test_pec_preview_is_separate_from_simulation_cache(self):
        import base64
        cfg=copy.deepcopy(CONFIG)
        cfg["pec_preview"]=True
        self.assertEqual(validate({"id":ID,"config":cfg},self.args)[1],cfg)
        with self.assertRaisesRegex(ValueError,"must not replace"):
            validate({"id":ID,"config":cfg,"case_key":"normal"},self.args)
        cfg["pec_preview"]="yes"
        with self.assertRaisesRegex(ValueError,"Invalid PEC preview"):
            validate({"id":ID,"config":cfg},self.args)
        path=Path(self.temp.name)/ID
        out=path/"out"
        out.mkdir(parents=True)
        (out/"result.json").write_text(json.dumps({"pec_preview":True,"mesh_cells":[2,3,4]}))
        (out/"PEC_dump.vtp").write_bytes(b"native-pec-test")
        j={"state":"done","path":path}
        result=self.runner.result(j)
        self.assertIs(result["pec_preview"],True)
        self.assertEqual(base64.b64decode(result["pec_vtp_base64"]),b"native-pec-test")
        self.assertEqual(result["mesh_cells"],[2,3,4])
        self.assertNotIn("s11",result)

    def test_demo_flag_in_the_launcher(self):
        cfg=load_config(Path(self.temp.name)/"demo"/"config.json")
        self.assertNotIn("--demo",server_command(cfg))
        cfg["demo"]=True
        self.assertIn("--demo",server_command(cfg))
        path=Path(self.temp.name)/"demo3"/"config.json"
        save_config(path.parent.mkdir(parents=True,mode=0o700) or path,{**load_config(Path(self.temp.name)/"demo"/"config.json"),"demo":"false"})
        path.chmod(0o600)
        with self.assertRaisesRegex(ValueError,"demo must be true or false"):
            load_config(path)
        ns=SimpleNamespace(cpu=False,gpu=False,engine=None,executor=None,port=None,demo=True)
        cfg2=load_config(Path(self.temp.name)/"demo2"/"config.json")
        self.assertTrue(apply_cli_overrides(cfg2,ns)["demo"])

    def test_private_config(self):
        path = Path(self.temp.name)/"settings"/"config.json"
        a = load_config(path)
        self.assertEqual(a,load_config(path))
        self.assertEqual(path.stat().st_mode & 0o777,0o600)
        self.assertNotIn(a["token"],server_command(a))
        self.assertEqual(a["timeout"],0)
        self.assertEqual(server_command(a)[server_command(a).index("--timeout")+1],"0")
        self.assertNotIn("max_memory_gib",a)
        a["max_memory_gib"]=48  # existing settings are accepted, but ignored
        self.assertNotIn("--max-memory-gib",server_command(a))
        self.assertNotIn("max_cells",a)
        a["max_cells"]=20_000_000  # legacy settings must not impose a ceiling
        self.assertNotIn("--max-cells",server_command(a))

    def test_cpu_gpu_cli_shortcuts(self):
        cfg = load_config(Path(self.temp.name) / "gpu-cpu" / "config.json")
        def ns(**kw):
            args = dict(cpu=False, gpu=False, engine=None, executor=None, port=None, demo=False)
            args.update(kw)
            return SimpleNamespace(**args)
        apply_cli_overrides(cfg, ns(cpu=True))
        self.assertEqual((cfg["engine"], cfg["executor"]), ("cpu", "docker"))
        apply_cli_overrides(cfg, ns(gpu=True))
        self.assertEqual((cfg["engine"], cfg["executor"]), ("gpu", "local"))
        cmd = server_command(cfg)
        self.assertIn("--engine", cmd)
        self.assertEqual(cmd[cmd.index("--engine") + 1], "gpu")
        apply_cli_overrides(cfg, ns(engine="gpu-reference", executor="local"))
        self.assertEqual(cfg["engine"], "gpu-reference")
        apply_cli_overrides(cfg, ns(port=8766))
        self.assertEqual(cfg["port"], 8766)

    def test_gpu_reference_needs_the_local_executor(self):
        path=Path(self.temp.name)/"settings"/"config.json"
        cfg=load_config(path)
        env={**os.environ,"RADIATORS_RUNNER_TOKEN":cfg["token"]}
        r=subprocess.run([sys.executable,str(Path(__file__).with_name("remote_runner.py")),
                          "--origin","https://example.com",
                          "--engine","gpu-reference","--executor","docker","--work-dir",str(path.parent/"work")],
                         capture_output=True,text=True,env=env)
        self.assertEqual(r.returncode,2)
        self.assertIn("gpu-reference needs a solver build with the GPU engine",r.stderr)

    def test_failure_reason(self):
        fallback = "Native openEMS exited with code 1; inspect log"
        message = "Mesh exceeds cell budget: 7932232 > 7500000"
        log = 'Traceback (most recent call last):\n  File "simulate_v2.py", line 258\n    raise ValueError(message)\nValueError: ' + message + '\n'
        self.assertEqual(failure_reason(log, fallback), message)
        self.assertEqual(failure_reason("ValueError: first\nRuntimeError: final\n", fallback), "final")
        self.assertEqual(failure_reason("ERROR: Invalid mesh\n", fallback), "Invalid mesh")
        self.assertEqual(failure_reason("WARNING: mesh is coarse\n", fallback), fallback)
        self.assertEqual(failure_reason("", fallback), fallback)

    def test_failed_job_reports_the_cause(self):
        self.args.image = "radiators-openems:ci"
        for code, output, expected in (
                (1, b"Traceback (most recent call last):\nValueError: Mesh too large\n", "Mesh too large"),
                (1, b"killed\n", "Native openEMS exited with code 1; inspect log"),
                (0, b"", "Native openEMS completed without a result file; inspect log")):
            path = Path(self.temp.name) / f"job-{code}-{len(output)}"
            path.mkdir()
            j = {"id": ID, "path": path, "state": "starting", "cancel": threading.Event(),
                 "created": time.monotonic(), "error": None}
            def launch(*args, **kwargs):
                kwargs["stdout"].write(output)
                return SimpleNamespace(returncode=code, poll=lambda: code)
            with patch("remote_runner.subprocess.Popen", side_effect=launch):
                self.runner.execute(j, 2)
            self.assertEqual(j["state"], "failed")
            self.assertTrue(j["error"].startswith(expected), j["error"])
            self.assertEqual(self.runner.snapshot(j)["log"], output.decode())

    def test_limits(self):
        cfg=copy.deepcopy(CONFIG)
        self.assertEqual(validate({"id":ID,"config":cfg},self.args)[2:],(2,))
        cfg["solver"]["resources"]["memory_gib"]=24
        self.assertEqual(validate({"id":ID,"config":cfg},self.args)[2:],(2,))
        cfg["solver"]["resources"]["cpus"]=5
        with self.assertRaises(ValueError): validate({"id":ID,"config":cfg},self.args)
        cfg=copy.deepcopy(CONFIG)
        cfg["scripts"]={}
        with self.assertRaises(ValueError): validate({"id":ID,"config":cfg},self.args)

    def test_project_mesh_budget_has_no_runner_ceiling(self):
        for budget in (200_000_000, 2_000_000_000):
            cfg=copy.deepcopy(CONFIG)
            cfg["mesh"]["max_cells"]=budget
            _, resolved, _ = validate({"id":ID,"config":cfg},self.args)
            self.assertEqual(resolved["mesh"]["max_cells"],budget)
        for invalid in (0, -1, 1.5, True, "200M", float("inf"), float("nan")):
            cfg=copy.deepcopy(CONFIG)
            cfg["mesh"]["max_cells"]=invalid
            with self.assertRaisesRegex(ValueError,"Invalid max cells"):
                validate({"id":ID,"config":cfg},self.args)

    def test_parallel_cpu_budget_ignores_memory_metadata(self):
        gate=threading.Event()
        entered=[]
        def fake(j, cpus):
            with self.runner.lock:
                entered.append(j["id"])
                j["state"]="running"
            gate.wait(3)
            with self.runner.lock:
                j.update(state="done",seconds=.01)
        def wait_for(predicate):
            for _ in range(200):
                if predicate(): return
                time.sleep(.01)
            self.fail("scheduler did not reach expected state")
        with patch.object(self.runner,"execute",side_effect=fake):
            try:
                for ident in ("1"*32,"2"*32,"3"*32):
                    cfg=copy.deepcopy(CONFIG)
                    cfg["solver"]["resources"]["memory_gib"]=24
                    self.runner.submit({"id":ident,"config":cfg})
                wait_for(lambda:len(entered)==2)
                self.assertEqual(self.runner.get_job("3"*32)["state"],"queued")
                gate.set()
                wait_for(lambda:len(entered)==3 and all(j["state"]=="done" for j in self.runner.jobs.values()))
            finally: gate.set()

    def test_immediate_case_start_requires_free_cpu(self):
        gate = threading.Event()
        def fake(j, cpus):
            gate.wait(3)
            with self.runner.lock:
                j.update(state="done", seconds=.01)
        with patch.object(self.runner, "execute", side_effect=fake):
            try:
                for ident in ("1"*32, "2"*32):
                    self.runner.submit({"id":ident,"config":copy.deepcopy(CONFIG),"require_capacity":True})
                self.assertEqual(sum(j["cpus"] for j in self.runner.jobs.values() if j["state"]=="starting"),4)
                self.assertEqual(self.runner.cpu_capacity(), {"ncpu":4,"free_cpu":0})
                with self.assertRaisesRegex(RuntimeError,"CPU capacity unavailable"):
                    self.runner.submit({"id":"3"*32,"config":copy.deepcopy(CONFIG),"require_capacity":True})
                self.assertNotIn("3"*32,self.runner.jobs)
            finally:
                gate.set()
                for _ in range(200):
                    if all(j["state"]=="done" for j in self.runner.jobs.values()):break
                    time.sleep(.01)
                self.assertEqual(self.runner.cpu_capacity(), {"ncpu":4,"free_cpu":4})

    def test_cpu_budget_and_cancel_queued_job(self):
        gate=threading.Event()
        entered=[]
        def fake(j, cpus):
            with self.runner.lock:
                entered.append(j["id"])
                j["state"]="running"
            gate.wait(3)
            with self.runner.lock:
                j.update(state="done",seconds=.01)
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]={"cpus":4,"memory_gib":24}
        with patch.object(self.runner,"execute",side_effect=fake):
            try:
                self.runner.submit({"id":"1"*32,"config":cfg})
                self.runner.submit({"id":"2"*32,"config":copy.deepcopy(cfg)})
                self.assertEqual(self.runner.get_job("2"*32)["state"],"queued")
                self.assertFalse(self.runner.release_queued(self.runner.get_job("1"*32)))
                self.assertFalse(self.runner.get_job("1"*32)["cancel"].is_set())
                self.assertTrue(self.runner.release_queued(self.runner.get_job("2"*32)))
                self.assertTrue(self.runner.release_queued(self.runner.get_job("2"*32)))
                self.assertEqual(self.runner.get_job("2"*32)["state"],"cancelled")
                self.assertEqual(self.runner.get_job("2"*32)["error"],"Released for rebalancing")
                self.assertEqual(self.runner.queue_status()["queued_jobs"],0)
                self.runner.submit({"id":"3"*32,"config":copy.deepcopy(cfg)})
                self.runner.cancel(self.runner.get_job("3"*32))
                self.assertEqual(self.runner.get_job("3"*32)["state"],"cancelled")
                gate.set()
                for _ in range(200):
                    if self.runner.get_job("1"*32)["state"]=="done":break
                    time.sleep(.01)
                self.assertEqual(entered,["1"*32])
                self.assertEqual(self.runner.get_job("1"*32)["state"],"done")
            finally:gate.set()

    def test_detached_batch_survives_missing_polls_and_respects_pool(self):
        gate = threading.Event()
        entered = []
        def fake(j, cpus):
            with self.runner.lock:
                j["state"] = "running"
                entered.append(j["id"])
            gate.wait(3)
            with self.runner.lock:
                j.update(state="done", seconds=.01)
        jobs = [{"id": str(n)*32, "config": copy.deepcopy(CONFIG)} for n in (1,2,3)]
        with patch.object(self.runner, "execute", side_effect=fake):
            try:
                self.assertEqual(self.runner.submit_many(jobs, "a"*32, 2), [j["id"] for j in jobs])
                self.assertEqual(self.runner.submit_many(jobs, "a"*32, 2), [j["id"] for j in jobs])
                with self.runner.lock:
                    for j in self.runner.jobs.values():
                        j["last_contact"] -= 86400
                    self.runner.dispatch_locked()
                self.assertEqual(self.runner.get_job("2"*32)["state"], "queued")
                self.assertFalse(self.runner.get_job(ID)["cancel"].is_set())
                gate.set()
                for _ in range(200):
                    if len(entered)==3 and all("finished_at" in j for j in self.runner.jobs.values()):break
                    time.sleep(.01)
                self.assertEqual(entered, [j["id"] for j in jobs])
                self.assertTrue(all(j["state"]=="done" for j in self.runner.jobs.values()))
                restored = Runner(self.args, [], Path(self.temp.name))
                self.assertEqual(len(restored.list_jobs()), 3)
                self.assertTrue(all(j["state"]=="done" for j in restored.list_jobs()))
            finally: gate.set()

    def test_queued_job_recovers_on_restart(self):
        cfg = copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"] = 4
        with patch.object(self.runner, "dispatch_locked"):
            self.runner.submit_many([{"id": ID, "config": cfg, "case_key": "test", "case_id": "default"}], "a"*32, 4)
        restored = Runner(self.args, [], Path(self.temp.name))
        self.assertEqual(restored.list_jobs()[0]["state"], "queued")
        self.assertEqual(restored.list_jobs()[0]["case_key"], "test")
        with patch.object(restored, "execute", side_effect=lambda j, cpus: j.update(state="done", seconds=.01)):
            with restored.lock: restored.dispatch_locked()
            for _ in range(200):
                if "finished_at" in restored.get_job(ID): break
                time.sleep(.01)
            self.assertEqual(restored.get_job(ID)["state"], "done")
            restored.purge(restored.get_job(ID))
        self.assertEqual(Runner(self.args, [], Path(self.temp.name)).list_jobs(), [])

    def test_disk_cache_has_no_retained_job_limit_and_observes_manual_cleanup(self):
        work = self.runner.work
        for i in range(300):
            ident = f"{i+100:032x}"
            path = work / ident
            path.mkdir()
            (path / "state.json").write_text(json.dumps({
                "id": ident, "state": "done", "cpus": 2, "created_at": i,
                "seconds": 1, "case_key": "even" if i % 2 == 0 else "odd",
                "case_id": str(i)
            }))
        self.assertEqual(self.runner.jobs, {})
        self.assertEqual(len(self.runner.list_jobs()), 300)
        self.assertEqual(len(self.runner.list_jobs({"even"})), 150)
        self.assertEqual(self.runner.queue_status()["queue_capacity"], 64)
        ident = f"{100:032x}"
        cached = self.runner.get_job(ident)
        self.assertIsNotNone(cached)
        (cached["path"] / "state.json").unlink()
        cached["path"].rmdir()
        self.assertIsNone(self.runner.get_job(ident))
        self.assertEqual(len(self.runner.list_jobs()), 299)
        with patch.object(self.runner, "dispatch_locked"):
            self.runner.submit({"id": ID, "config": copy.deepcopy(CONFIG)})
        self.assertEqual(self.runner.queue_status()["queue_capacity"], 63)

    def test_successful_rerun_replaces_disk_cache_without_erasing_other_cases(self):
        ids = [f"{i:032x}" for i in (1, 2, 3, 4)]
        def execute(job, cpus):
            if job["id"] == ids[2]:
                job.update(state="failed", seconds=1, error="test failure")
                return
            out = job["path"] / "out"
            out.mkdir()
            (out / "result.json").write_text("{}")
            job.update(state="done", seconds=1)
        with patch.object(self.runner, "execute", side_effect=execute):
            for ident, key in zip(ids, ["same", "other", "same", "same"]):
                self.runner.submit({"id": ident, "config": copy.deepcopy(CONFIG),
                                    "case_key": key, "case_id": "default"})
                for _ in range(200):
                    with self.runner.lock:
                        if ident not in self.runner.jobs:
                            break
                    time.sleep(.01)
                self.assertIsNotNone(self.runner.get_job(ident))
                if ident == ids[2]:
                    self.assertIsNotNone(self.runner.get_job(ids[0]))
        self.assertIsNone(self.runner.get_job(ids[0]))
        self.assertIsNone(self.runner.get_job(ids[2]))
        self.assertIsNotNone(self.runner.get_job(ids[1]))
        self.assertEqual(self.runner.get_job(ids[3])["state"], "done")
        self.assertEqual(self.runner.jobs, {})
        self.assertEqual(len(self.runner.list_jobs({"same"})), 1)

    def test_batch_rejects_all_on_invalid_case(self):
        good = {"id": ID, "config": copy.deepcopy(CONFIG)}
        bad = {"id": "2"*32, "config": {}}
        with self.assertRaises(ValueError):
            self.runner.submit_many([good, bad], "a"*32, 4)
        self.assertEqual(self.runner.jobs, {})

    def test_docker_has_cpu_limit_but_no_memory_limit(self):
        from unittest.mock import MagicMock
        self.args.image="radiators-openems:ci"
        path=Path(self.temp.name)/"job"
        path.mkdir()
        j={"id":ID,"path":path,"state":"starting","cancel":threading.Event(),
           "created":time.monotonic(),"error":None}
        process=MagicMock()
        process.poll.return_value=0
        process.returncode=0
        with patch("remote_runner.subprocess.Popen",return_value=process) as launch:
            self.runner.execute(j,2)
        cmd=launch.call_args.args[0]
        self.assertIn("--cpus=2",cmd)
        self.assertIn("RADIATORS_OPENEMS_THREADS=2",cmd)
        self.assertIn("OPENEMS_ENGINE=cpu",cmd)
        self.assertFalse(any(a.startswith(("--memory","--memory-swap")) for a in cmd))

    def gpu_runner(self, devices=2, slots=1, engine="gpu", executor="local"):
        args=SimpleNamespace(**{**vars(self.args),"engine":engine,"executor":executor,
                                "gpu_devices":devices,"gpu_slots":slots,"image":"x"})
        return Runner(args,[],Path(tempfile.mkdtemp(dir=self.temp.name)))

    def test_gpu_jobs_get_one_device_each_and_wait_for_a_free_one(self):
        runner=self.gpu_runner(devices=2)
        gate=threading.Event()
        def fake(j,cpus):
            with runner.lock: j["state"]="running"
            gate.wait(3)
            with runner.lock: j.update(state="done",seconds=.01)
        def wait_for(predicate):
            for _ in range(200):
                if predicate(): return
                time.sleep(.01)
            self.fail("scheduler did not reach expected state")
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"]=1
        with patch.object(runner,"execute",side_effect=fake):
            try:
                for ident in ("1"*32,"2"*32,"3"*32):
                    runner.submit({"id":ident,"config":copy.deepcopy(cfg)})
                wait_for(lambda:sum(j["state"]=="running" for j in runner.jobs.values())==2)
                running={j["gpu"] for j in runner.jobs.values() if j["state"]=="running"}
                self.assertEqual(running,{0,1})
                self.assertEqual(runner.get_job("3"*32)["state"],"queued")
                self.assertIsNone(runner.get_job("3"*32).get("gpu"))
                self.assertEqual([d["free_slots"] for d in runner.gpu_status()],[0,0])
                gate.set()
                wait_for(lambda:all(j["state"]=="done" for j in runner.jobs.values()))
                self.assertEqual([d["free_slots"] for d in runner.gpu_status()],[1,1])
            finally: gate.set()

    def test_gpu_slots_allow_sharing_a_device(self):
        runner=self.gpu_runner(devices=1,slots=2)
        gate=threading.Event()
        def fake(j,cpus):
            with runner.lock: j["state"]="running"
            gate.wait(3)
            with runner.lock: j.update(state="done",seconds=.01)
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"]=1
        with patch.object(runner,"execute",side_effect=fake):
            try:
                for ident in ("1"*32,"2"*32,"3"*32):
                    runner.submit({"id":ident,"config":copy.deepcopy(cfg)})
                for _ in range(200):
                    if sum(j["state"]=="running" for j in runner.jobs.values())==2: break
                    time.sleep(.01)
                self.assertEqual(sum(j["state"]=="running" for j in runner.jobs.values()),2)
                self.assertEqual(runner.gpu_status()[0]["free_slots"],0)
            finally:
                gate.set()
                # Let worker threads persist their final state before tearDown removes the directory.
                for _ in range(300):
                    with runner.lock:
                        if all("finished_at" in j for j in runner.jobs.values()): break
                    time.sleep(.01)

    def test_immediate_jobs_need_a_free_gpu_slot(self):
        runner=self.gpu_runner(devices=1)
        gate=threading.Event()
        def fake(j,cpus):
            with runner.lock: j["state"]="running"
            gate.wait(3)
            with runner.lock: j.update(state="done",seconds=.01)
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"]=1
        with patch.object(runner,"execute",side_effect=fake):
            try:
                runner.submit({"id":"1"*32,"config":copy.deepcopy(cfg),"require_capacity":True})
                with self.assertRaisesRegex(RuntimeError,"GPU capacity unavailable"):
                    runner.submit({"id":"2"*32,"config":copy.deepcopy(cfg),"require_capacity":True})
                runner.submit({"id":"3"*32,"config":copy.deepcopy(cfg)})  # queues for the device
                self.assertEqual(runner.get_job("3"*32)["state"],"queued")
            finally:
                gate.set()
                for _ in range(300):
                    with runner.lock:
                        if all("finished_at" in j for j in runner.jobs.values()): break
                    time.sleep(.01)

    def test_gpu_runner_has_no_cpu_allocation(self):
        runner=self.gpu_runner(devices=2)
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"]=64   # far above max_cpus: ignored on a GPU runner
        with patch.object(runner,"execute"):
            runner.submit({"id":"1"*32,"config":cfg},)
            self.assertEqual(runner.get_job("1"*32)["cpus"],0)
        cap=runner.capacity()
        self.assertEqual(cap,{"slots":2,"free_slots":2-sum(j.get("gpu") is not None and j["state"] in ("starting","running") for j in runner.jobs.values())})
        self.assertNotIn("ncpu",cap)
        self.assertNotIn("free_cpu",cap)
        # A CPU pool is meaningless here and a large one must not be rejected.
        with patch.object(runner,"execute"):
            runner.submit_many([{"id":"2"*32,"config":copy.deepcopy(CONFIG)}],pool=999)
        self.assertEqual(self.runner.capacity()["ncpu"],4)  # the CPU engine still reports CPUs

    def test_gpu_runner_still_validates_a_supplied_cpu_count(self):
        runner=self.gpu_runner(devices=1)
        cfg=copy.deepcopy(CONFIG)
        cfg["solver"]["resources"]["cpus"]="abc"
        with self.assertRaisesRegex(ValueError,"Invalid CPU count"):
            runner.submit({"id":"1"*32,"config":cfg})

    def test_cpu_runner_fails_a_stored_job_from_a_gpu_runner(self):
        gpu=self.gpu_runner(devices=1)
        with patch.object(gpu,"dispatch_locked"):
            gpu.submit({"id":"1"*32,"config":copy.deepcopy(CONFIG)})
        self.assertEqual(gpu.get_job("1"*32)["state"],"queued")
        args=SimpleNamespace(**{**vars(self.args),"engine":"cpu","executor":"docker"})
        cpu=Runner(args,[],gpu.work)
        job=cpu.get_job("1"*32)
        self.assertEqual(job["state"],"failed")
        self.assertIn("GPU runner",job["error"])

    def test_runner_removes_leftover_field_dumps_unless_kept(self):
        from unittest.mock import MagicMock
        self.args.image="radiators-openems:ci"
        for keep,failed in ((False,False),(False,True),(True,True)):
            with self.subTest(keep=keep,failed=failed):
                self.args.keep_field_data=keep
                path=Path(tempfile.mkdtemp(dir=self.temp.name))
                (path/"out/fdtd").mkdir(parents=True)
                (path/"out/fdtd/nf2ff_E_0.h5").write_bytes(b"x"*100)
                if not failed:
                    (path/"out/result.json").write_text("{}")
                j={"id":ID,"path":path,"state":"starting","cancel":threading.Event(),"created":0,"error":None}
                process=MagicMock()
                process.poll.return_value=0
                process.returncode=1 if failed else 0
                with patch("remote_runner.subprocess.Popen",return_value=process):
                    self.runner.execute(j,2)
                self.assertEqual(j["state"],"failed" if failed else "done")
                self.assertEqual((path/"out/fdtd").exists(),keep)
        self.args.keep_field_data=False

    def test_runner_removes_field_dumps_of_a_cancelled_job_and_honours_the_environment(self):
        from unittest.mock import MagicMock
        self.args.image="radiators-openems:ci"
        for env,expect_kept in (({},False),({"RADIATORS_KEEP_FIELD_DATA":"1"},True)):
            with self.subTest(env=env):
                path=Path(tempfile.mkdtemp(dir=self.temp.name))
                (path/"out/fdtd").mkdir(parents=True)
                (path/"out/fdtd/nf2ff_E_0.h5").write_bytes(b"x"*100)
                j={"id":ID,"path":path,"state":"starting","cancel":threading.Event(),"created":0,"error":None}
                process=MagicMock()
                process.returncode=-15
                stopped=[False]
                process.poll.side_effect=lambda:0 if stopped[0] else None
                def sleep(_):
                    j["cancel"].set()
                with (patch.dict("os.environ",env),
                      patch("remote_runner.subprocess.Popen",return_value=process),
                      patch("remote_runner.time.sleep",side_effect=sleep),
                      patch.object(self.runner,"remove_container",side_effect=lambda _:stopped.__setitem__(0,True))):
                    self.runner.execute(j,2)
                self.assertEqual(j["state"],"cancelled")
                self.assertEqual((path/"out/fdtd").exists(),expect_kept)

    def test_cpu_engine_has_no_devices(self):
        self.assertEqual(self.runner.gpu_devices,[])
        self.assertEqual(self.runner.gpu_status(),[])

    def test_commands_select_engine_and_device(self):
        path=Path(self.temp.name)/"job"
        path.mkdir(exist_ok=True)
        j={"id":ID,"path":path,"gpu":1}
        with patch.dict("os.environ",{"RADIATORS_RUNNER_TOKEN":TOKEN}):
            cmd,options=self.gpu_runner(executor="local").command(j,3,"n")
        self.assertNotIn("RADIATORS_RUNNER_TOKEN",options["env"])
        self.assertEqual(cmd[1].split("/")[-2:],["antennas","simulate_v2.py"])
        self.assertEqual(options["env"]["OPENEMS_ENGINE"],"gpu")
        self.assertEqual(options["env"]["RADIATORS_OPENEMS_GPU_DEVICE"],"1")
        self.assertNotIn("RADIATORS_OPENEMS_THREADS",options["env"],"a GPU job has no CPU allocation")
        self.assertTrue(options["start_new_session"])
        docker=self.gpu_runner(executor="docker")
        docker.docker=["docker"]
        cmd,options=docker.command(j,3,"n")
        self.assertEqual(cmd[cmd.index("--gpus")+1],"device=1")
        self.assertIn("OPENEMS_ENGINE=gpu",cmd)
        self.assertIn("RADIATORS_OPENEMS_GPU_DEVICE=0",cmd)  # the container sees one device
        self.assertIn("--network=none",cmd)
        self.assertNotIn("RADIATORS_KEEP_FIELD_DATA=1",cmd)
        docker.args.keep_field_data=True
        cmd,options=docker.command(j,3,"n")
        self.assertIn("RADIATORS_KEEP_FIELD_DATA=1",cmd,"the keep flag reaches the container")
        self.assertFalse(any(a.startswith("--cpus") or "RADIATORS_OPENEMS_THREADS" in a for a in cmd))
        self.runner.args.image="x"; self.runner.docker=["docker"]
        cpu_cmd,_=self.runner.command({"id":ID,"path":path},3,"n")
        self.assertIn("--cpus=3",cpu_cmd)  # the CPU engine still limits CPUs
        self.assertEqual(options,{})
        reference=self.gpu_runner(engine="gpu-reference")
        self.assertEqual([d["index"] for d in reference.gpu_devices],[0])

    def test_timeout_config_preserves_explicit_limit(self):
        path=Path(self.temp.name)/"config.json"
        cfg=load_config(path)
        for value in (0, 3600, 86400):
            cfg["timeout"]=value
            path.write_text(json.dumps(cfg))
            self.assertEqual(load_config(path)["timeout"],value)
        del cfg["timeout"]
        path.write_text(json.dumps(cfg))
        self.assertEqual(load_config(path)["timeout"],0)
        for invalid in (-1, True, 1.5, "0", None):
            cfg["timeout"]=invalid
            path.write_text(json.dumps(cfg))
            with self.assertRaisesRegex(ValueError,"timeout must be"):
                load_config(path)

    def test_wall_clock_timeout_is_optional_and_cancel_still_works(self):
        from unittest.mock import MagicMock
        self.args.image="radiators-openems:ci"
        for timeout,cancel,expected in ((0,False,"done"),(3600,False,"failed"),(0,True,"cancelled")):
            with self.subTest(timeout=timeout,cancel=cancel):
                self.args.timeout=timeout
                path=Path(tempfile.mkdtemp(dir=self.temp.name))
                (path/"out").mkdir()
                (path/"out/result.json").write_text("{}")
                j={"id":ID,"path":path,"state":"starting","cancel":threading.Event(),"created":0,"error":None}
                process=MagicMock()
                process.returncode=0
                clock=[0]
                stopped=[False]
                def poll():
                    return 0 if stopped[0] or clock[0]>=14400 else None
                def sleep(_):
                    clock[0]+=7200
                    if cancel: j["cancel"].set()
                def remove(_):
                    stopped[0]=True
                process.poll.side_effect=poll
                with (patch("remote_runner.subprocess.Popen",return_value=process),
                      patch("remote_runner.time.monotonic",side_effect=lambda:clock[0]),
                      patch("remote_runner.time.sleep",side_effect=sleep),
                      patch.object(self.runner,"remove_container",side_effect=remove) as cleanup):
                    self.runner.execute(j,2)
                self.assertEqual(j["state"],expected)
                if expected=="done":
                    self.assertEqual(j["seconds"],14400)
                    cleanup.assert_not_called()
                else:
                    cleanup.assert_called()
                    self.assertEqual(j["error"],"Runner wall-clock timeout" if expected=="failed" else None)

    def test_handler_survives_broken_write(self):
        server = RadiatorsHTTPServer(("127.0.0.1", 0), Handler)
        server.runner = self.runner
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = "http://127.0.0.1:" + str(server.server_port)
        req = Request(base + "/v1/health",
                      headers={"Authorization": "Bearer " + TOKEN, "Origin": ORIGIN}, method="GET")
        with patch.object(Handler, "_safe_reply", side_effect=BrokenPipeError):
            with self.assertRaises(http.client.RemoteDisconnected):
                urlopen(req, timeout=3)
        alive = Request(base + "/v1/health",
                        headers={"Authorization": "Bearer " + TOKEN, "Origin": ORIGIN}, method="GET")
        with urlopen(alive, timeout=3) as r:
            self.assertEqual(r.status, 200)
            self.assertEqual(json.load(r)["api_version"], 1)

    def test_api(self):
        def fake(j, cpus):
            path=j["path"]/"out"
            path.mkdir()
            (path/"result.json").write_text(json.dumps({"patterns":[{"file":"pattern_2450000000Hz.json"}]}))
            (path/"pattern_2450000000Hz.json").write_text(json.dumps({"radiation_valid":True}))
            with self.runner.lock:
                j.update(state="done", seconds=.01)
        http=RadiatorsHTTPServer(("127.0.0.1",0),Handler)
        http.runner=self.runner
        thread=threading.Thread(target=http.serve_forever,daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        base="http://127.0.0.1:"+str(http.server_port)
        def request(path,method="GET",body=None,token=TOKEN,origin=ORIGIN):
            headers={"Authorization":"Bearer "+token,"Origin":origin}
            if body is not None: headers["Content-Type"]="application/json"
            req=Request(base+path,data=json.dumps(body).encode() if body is not None else None,headers=headers,method=method)
            with urlopen(req,timeout=3) as r:
                self.assertEqual(r.headers["Access-Control-Allow-Origin"],ORIGIN)
                return json.load(r)
        with self.assertRaises(HTTPError) as e:
            request("/v1/health",token="bad")
        self.assertEqual(e.exception.code,403)
        self.assertIn("Invalid bearer token",json.load(e.exception)["error"])
        with self.assertRaises(HTTPError) as e:
            urlopen(base+"/v1/health",timeout=3)
        self.assertIn("Authorization header missing",json.load(e.exception)["error"])
        with self.assertRaises(HTTPError) as e:
            request("/v1/health",origin="https://wrong.example")
        self.assertEqual(json.load(e.exception)["error"],"Origin not allowed by runner")
        self.assertEqual(request("/v1/health")["api_version"],1)
        self.assertEqual(request("/v1/health")["ncpu"],4)
        self.assertEqual(request("/v1/health")["free_cpu"],4)
        self.assertEqual(request("/v1/health")["queued_jobs"],0)
        self.assertTrue(request("/v1/health")["release_queued"])
        self.assertIsNone(request("/v1/health")["lease_timeout"])
        self.assertTrue(request("/v1/health")["detached_jobs"])
        self.assertIs(request("/v1/health")["memory_limit"],False)
        self.assertIsNone(request("/v1/health")["max_memory_gib"])
        self.assertIsNone(request("/v1/health")["max_cells"])
        self.assertEqual(request("/v1/jobs"),{"jobs":[]})
        with patch.object(self.runner,"execute",side_effect=fake):
            self.assertEqual(request("/v1/jobs","POST",{"id":ID,"config":CONFIG})["id"],ID)
            for _ in range(100):
                if request("/v1/jobs/"+ID)["state"]=="done": break
                time.sleep(.01)
            r=request("/v1/jobs/"+ID+"/result")
            self.assertEqual(r["generator"],"remote native openEMS")
            self.assertTrue(r["patterns"][0]["record"]["radiation_valid"])
            template = dict(CONFIG, materials=[], parameters={"L": 50})
            metadata = {"editor_template_config": template, "editor_resolved_config": CONFIG,
                        "editor_case_index": 2}
            share_endpoint = "/v1/jobs/"+ID+"/share"
            with self.assertRaises(HTTPError) as e:
                request(share_endpoint, "POST", metadata, token="bad")
            self.assertEqual(e.exception.code, 403)
            with self.assertRaises(HTTPError) as e:
                request(share_endpoint, "POST", dict(metadata, editor_resolved_config=dict(CONFIG, name="wrong")))
            self.assertEqual(e.exception.code, 400)
            share = request(share_endpoint, "POST", metadata)["path"]
            self.assertEqual(share, request(share_endpoint, "POST", metadata)["path"])
            def public(path):
                with urlopen(Request(base+path,headers={"Origin":ORIGIN}),timeout=3) as response:
                    self.assertEqual(response.headers["Access-Control-Allow-Origin"],ORIGIN)
                    return json.load(response)
            shared = public(share)
            self.assertEqual(shared["editor_template_config"], template)
            self.assertEqual(shared["editor_resolved_config"], CONFIG)
            self.assertEqual(shared["editor_case_index"], 2)
            self.assertTrue(shared["patterns"][0]["record"]["radiation_valid"])
            self.assertNotIn("secret", shared)
            with self.assertRaises(HTTPError) as e:
                public("/v1/jobs/"+ID+"/result")
            self.assertEqual(e.exception.code,403)
            with self.assertRaises(HTTPError) as e:
                public(share[:-6]+("0" if share[-6]!="0" else "1")+".json")
            self.assertEqual(e.exception.code,404)
            restored = Runner(self.args, [], self.runner.work)
            self.assertEqual(restored.shared_result(ID, share.rsplit("/",1)[1][32:-5])["editor_case_index"],2)
            self.assertTrue(request(share_endpoint,"DELETE")["revoked"])
            with self.assertRaises(HTTPError) as e:
                public(share)
            self.assertEqual(e.exception.code,404)
            new_share = request(share_endpoint,"POST",metadata)["path"]
            self.assertNotEqual(new_share,share)
            self.assertEqual(request("/v1/jobs")["jobs"][0]["state"], "done")
            for _ in range(200):
                if "finished_at" in self.runner.get_job(ID): break
                time.sleep(.01)
            self.assertEqual(request("/v1/jobs/"+ID+"/result","DELETE")["deleted"], True)
            with self.assertRaises(HTTPError) as e:
                public(new_share)
            self.assertEqual(e.exception.code,404)
            self.assertEqual(request("/v1/jobs"), {"jobs":[]})
            batch = {"id":"a"*32,"jobs":[{"id":str(n)*32,"config":CONFIG,"case_id":"case-"+str(n),"case_key":"hash-"+str(n)} for n in (2,3)]}
            self.assertEqual(request("/v1/batches","POST",batch)["ids"],["2"*32,"3"*32])
            self.assertEqual(request("/v1/batches","POST",batch)["ids"],["2"*32,"3"*32])
            for _ in range(200):
                if all("finished_at" in j for j in self.runner.jobs.values()):break
                time.sleep(.01)
            self.assertEqual(len(request("/v1/jobs")["jobs"]),2)
            self.assertTrue(all(j["state"]=="done" for j in request("/v1/jobs")["jobs"]))


if __name__ == "__main__":
    unittest.main()
