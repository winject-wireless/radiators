#!/usr/bin/env python3
"""Authenticated, resource-budgeted native openEMS runner for a trusted host.

Run on loopback behind HTTPS (see README). Docker is required; the server never
executes submitted scripts, mounts the repository read-only, and isolates jobs.
"""
import argparse
import faulthandler
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import sys
import ssl
import subprocess
import fcntl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
from restore_openems_image import docker_command

ROOT = Path(__file__).resolve().parents[1]
ID = re.compile(r"[a-f0-9]{32}")
PATTERN = re.compile(r"pattern_[0-9]+Hz\.json")
MAX_BODY = 2 * 1024**2
MAX_BATCH_BODY = 32 * 1024**2
MAX_ACTIVE = 64
MAX_SHARE_BODY = 8 * 1024**2
SHARE_PATH = re.compile(r"/v1/results/([a-f0-9]{32})([a-f0-9]{64})\.json")
ENGINES = ('cpu', 'gpu', 'gpu-reference')
TERMINAL = {"done", "failed", "cancelled"}
SHAPES = {"box", "cylinder", "cylindrical_shell", "sphere", "spherical_shell",
          "wire", "polyhedron", "helix", "hemisphere", "hemispherical_shell"}


def detect_gpus():
    """NVIDIA devices as reported by nvidia-smi: [{index, name, memory_total_mib, memory_free_mib}].

    Best effort: an empty list means none were found or the tool is missing
    (AMD and Apple GPUs report no memory here; use --gpu-devices to count them).
    """
    # WSL puts nvidia-smi next to its driver libraries, often outside PATH.
    smi = shutil.which("nvidia-smi") or shutil.which("nvidia-smi", path="/usr/lib/wsl/lib") or "nvidia-smi"
    try:
        out = subprocess.run([smi, "--query-gpu=index,name,memory.total,memory.free",
                              "--format=csv,noheader,nounits"], capture_output=True, text=True,
                             timeout=5, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    gpus = []
    for line in out.splitlines():
        parts = [x.strip() for x in line.split(",")]
        if len(parts) == 4 and parts[0].isdigit():
            gpus.append({"index": int(parts[0]), "name": parts[1],
                         "memory_total_mib": int(float(parts[2])), "memory_free_mib": int(float(parts[3]))})
    return gpus


def failure_reason(log, fallback):
    """Prefer the final Python exception or an explicit solver error over an exit code."""
    lines = log.splitlines()
    # Python prints the exception after its stack frames; searching from the end
    # reports the last of a chain.
    for pattern in (r"^(?:[\w.]*\.)?(?:[A-Za-z_]\w*(?:Error|Exception)|Error|Exception|SystemExit|KeyboardInterrupt):\s*(.+)$",
                    r"(?i)^\s*(?:fatal(?: error)?|error|docker: Error response from daemon)\s*:\s*(.+)$"):
        for line in reversed(lines):
            match = re.match(pattern, line)
            if match:
                return match.group(1).strip()[:1000]
    return fallback


def log_tail(path):
    """The last 64 KiB of a job log, or "" before the log exists."""
    try:
        with path.open("rb") as f:
            f.seek(max(0, os.fstat(f.fileno()).st_size - 65536))
            return f.read(65536).decode("utf-8", errors="replace")
    except FileNotFoundError:
        return ""


def checked_number(x, lo, hi, label, integer=False):
    if type(x) not in (int, float) or not math.isfinite(x) or not lo <= x <= hi or (integer and int(x) != x):
        raise ValueError("Invalid " + label)
    return int(x) if integer else x


def validate(payload, args):
    if not isinstance(payload, dict) or not isinstance(payload.get("id"), str) or not ID.fullmatch(payload["id"]):
        raise ValueError("Invalid job ID")
    c = payload.get("config")
    if not isinstance(c, dict) or c.get("schema_version") != 2 or c.get("units") != "mm":
        raise ValueError("Expected resolved schema v2 config in mm")
    if "pec_preview" in c and type(c["pec_preview"]) is not bool:
        raise ValueError("Invalid PEC preview flag")
    if c.get("pec_preview") and payload.get("case_key") is not None:
        raise ValueError("PEC preview must not replace a simulation cache")
    if any(k in c for k in ("scripts", "generator", "sweep", "parameters")):
        raise ValueError("Send resolved geometry only; remote script execution is disabled")
    geometry = c.get("geometry")
    if not isinstance(geometry, list) or not 1 <= len(geometry) <= 10000:
        raise ValueError("Invalid geometry list")
    if any(not isinstance(g, dict) or "script" in g or g.get("shape", g.get("type")) not in SHAPES for g in geometry):
        raise ValueError("Unsupported geometry")
    if not isinstance(c.get("solver", {}), dict) or not isinstance(c.get("mesh", {}), dict):
        raise ValueError("Invalid solver or mesh")
    s = c.setdefault("solver", {})
    r = s.get("resources", {})
    if not isinstance(r, dict):
        raise ValueError("Invalid resources")
    # GPU engines schedule on GPU slots only: no CPU budget, so the count is ignored.
    if getattr(args, "engine", "cpu") == "cpu":
        cpus = checked_number(r.get("cpus", 2), 1, args.max_cpus, "CPU count", True)
    else:
        if "cpus" in r:
            checked_number(r["cpus"], 1, math.inf, "CPU count", True)
        cpus = 0
    # memory_gib remains native CI metadata; the remote runner schedules CPUs (CPU engine) or GPU slots.
    checked_number(s.get("max_timesteps", 20000), 1, args.max_timesteps, "max timesteps", True)
    mesh = c.setdefault("mesh", {})
    # The project owns its mesh budget; the native runner has no cell ceiling.
    checked_number(mesh.get("max_cells", 5000000), 1, math.inf, "max cells", True)
    return payload["id"], c, cpus


class Runner:
    def __init__(self, args, docker, work):
        self.args, self.docker, self.work = args, docker, work
        self.engine = getattr(args, "engine", "cpu")
        self.executor = getattr(args, "executor", "docker")
        self.gpu_slots = max(1, getattr(args, "gpu_slots", 1))
        self.gpu_devices = self.discover_gpus()
        self.lock = threading.RLock()
        self.jobs = {}
        self.closing = False
        self.work.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.restore()

    def discover_gpus(self):
        """Devices jobs can be assigned to: [] for the CPU engine."""
        if self.engine == "cpu":
            return []
        if self.engine == "gpu-reference":
            return [{"index": 0, "name": "openEMS reference backend (CPU)"}]
        found = detect_gpus()
        count = getattr(self.args, "gpu_devices", 0) or len(found) or 1
        by_index = {g["index"]: g for g in found}
        return [by_index.get(i, {"index": i, "name": None}) for i in range(count)]

    def gpu_status(self):
        """Per-device slots and (when nvidia-smi knows them) memory, for /v1/health."""
        with self.lock:
            busy = {}
            for j in self.jobs.values():
                if j["state"] in ("starting", "running") and j.get("gpu") is not None:
                    busy[j["gpu"]] = busy.get(j["gpu"], 0) + 1
        live = {g["index"]: g for g in detect_gpus()} if self.engine == "gpu" else {}
        out = []
        for d in self.gpu_devices:
            d = {**d, **live.get(d["index"], {})}
            out.append({"kind": "gpu", "index": d["index"], "name": d.get("name"),
                        "backend": "reference" if self.engine == "gpu-reference" else "auto",
                        "memory_total_mib": d.get("memory_total_mib"), "memory_free_mib": d.get("memory_free_mib"),
                        "slots": self.gpu_slots, "free_slots": max(0, self.gpu_slots - busy.get(d["index"], 0))})
        return out

    def free_gpu_locked(self, active):
        """The least loaded device with a free slot, or None. Caller holds the lock."""
        load = {d["index"]: 0 for d in self.gpu_devices}
        for a in active:
            if a.get("gpu") in load:
                load[a["gpu"]] += 1
        free = [i for i, n in load.items() if n < self.gpu_slots]
        return min(free, key=lambda i: (load[i], i)) if free else None

    def persist(self, j):
        # A rename makes each job's metadata visible atomically.
        data = {k: j.get(k) for k in ("id", "state", "error", "cpus", "name",
                "created_at", "seconds", "batch_id", "pool", "case_key", "case_id", "gpu")}
        target = j["path"] / "state.json"
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, allow_nan=False))
        tmp.replace(target)

    def stored_job(self, path):
        """Read job metadata directly from its directory, without a separate index."""
        try:
            if not ID.fullmatch(path.name) or not path.is_dir() or path.is_symlink():
                return None
            data = json.loads((path / "state.json").read_text())
            if (data["id"] != path.name or type(data["cpus"]) is not int or data["cpus"] < 0 or
                    data["state"] not in TERMINAL | {"queued", "starting", "running"}):
                return None
            j = dict(data, path=path, cancel=threading.Event(), created=time.monotonic(),
                     last_contact=time.monotonic(), gpu=data.get("gpu"))
            if j.get("seconds") is None:
                j.pop("seconds", None)
            if j["state"] in TERMINAL:
                j["finished_at"] = time.monotonic()
            return j
        except (OSError, ValueError, TypeError, KeyError):
            return None

    def get_job(self, ident):
        with self.lock:
            job = self.jobs.get(ident)
            if job is not None:
                return job
            if not ID.fullmatch(ident):
                return None
            job = self.stored_job(self.work / ident)
            return job if job and job["state"] in TERMINAL else None

    def restore(self):
        # Do not pretend an interrupted FDTD process can resume from a checkpoint.
        # Completed results and queued inputs survive a runner restart.
        for path in self.work.iterdir():
            j = self.stored_job(path)
            if not j or j["state"] in TERMINAL:
                continue
            ident, cpus = j["id"], j["cpus"]
            if j["state"] in ("starting", "running"):
                if self.executor == "docker":
                    self.remove_container("radiators-remote-" + ident)
                j.update(state="failed", seconds=0, error="Runner restarted during simulation; rerun this case")
                self.persist(j)
            if j["state"] == "queued" and cpus < 1 and not self.gpu_devices:
                # Stored by a GPU runner (no CPU allocation); a CPU runner cannot schedule it.
                j.update(state="failed", seconds=0, error="Job was submitted to a GPU runner; rerun this case")
                self.persist(j)
            if j["state"] == "queued":
                try:
                    validate({"id": ident, "config": json.loads((path / "config.json").read_text())}, self.args)
                except (ValueError, OSError) as exc:
                    j.update(state="failed", seconds=0, error="Stored job exceeds current runner limits or is invalid: " + str(exc))
                    self.persist(j)
            if j["state"] not in TERMINAL:
                self.jobs[ident] = j
        self.jobs = dict(sorted(self.jobs.items(), key=lambda item: item[1]["created_at"]))

    def cpu_capacity(self):
        with self.lock:
            used = sum(j["cpus"] for j in self.jobs.values() if j["state"] in ("starting", "running"))
            return {"ncpu": self.args.max_cpus, "free_cpu": max(0, self.args.max_cpus - used)}

    def gpu_capacity(self):
        with self.lock:
            total = len(self.gpu_devices) * self.gpu_slots
            return {"slots": total, "free_slots": max(0, total - sum(j.get("gpu") is not None for j in self.jobs.values() if j["state"] in ("starting", "running")))}

    def capacity(self):
        """What /v1/health reports as schedulable: CPUs for the CPU engine, GPU slots (no CPUs) otherwise."""
        if self.gpu_devices:
            return self.gpu_capacity()
        return {**self.cpu_capacity(), "max_cpus": self.args.max_cpus, "ncpu_pool": self.args.max_cpus}

    def host_specs(self):
        specs = {"logical_cpus": os.cpu_count(), "executor": self.executor}
        try:
            for line in Path("/proc/cpuinfo").read_text().splitlines():
                if line.startswith("model name"):
                    specs["cpu_model"] = line.split(":", 1)[1].strip()
                    break
            mem = {}
            for line in Path("/proc/meminfo").read_text().splitlines():
                name, value = line.split(":", 1)
                if name in ("MemTotal", "MemAvailable"):
                    mem[name] = int(value.split()[0]) * 1024
            specs.update(memory_total_bytes=mem.get("MemTotal"), memory_available_bytes=mem.get("MemAvailable"))
        except (OSError, ValueError, IndexError):
            pass
        return specs

    def queue_status(self):
        with self.lock:
            queued = [j for j in self.jobs.values() if j["state"] == "queued"]
            active = sum(j["state"] not in TERMINAL for j in self.jobs.values())
            return {"queued_jobs": len(queued), "queued_cpus": sum(j["cpus"] for j in queued),
                    "active_jobs": active, "queue_capacity": max(0, MAX_ACTIVE-active)}

    def submit(self, payload):
        return self.submit_many([payload])[0]

    def submit_many(self, payloads, batch_id=None, pool=None):
        if not isinstance(payloads, list) or not 1 <= len(payloads) <= MAX_ACTIVE:
            raise ValueError("Expected 1 to 64 jobs")
        if batch_id is not None and (not isinstance(batch_id, str) or not ID.fullmatch(batch_id)):
            raise ValueError("Invalid batch ID")
        if pool is not None and not self.gpu_devices:
            pool = checked_number(pool, 1, self.args.max_cpus, "batch CPU pool", True)
        elif pool is not None:
            pool = None   # a CPU pool means nothing on a GPU runner
        prepared = []
        for payload in payloads:
            ident, cfg, cpus = validate(payload, self.args)
            if len(json.dumps(cfg, allow_nan=False).encode()) > MAX_BODY:
                raise ValueError("Individual job configuration too large")
            case_key, case_id = payload.get("case_key"), payload.get("case_id")
            if case_key is not None and (not isinstance(case_key, str) or len(case_key) > 100):
                raise ValueError("Invalid case key")
            if case_id is not None and (not isinstance(case_id, str) or len(case_id) > 160):
                raise ValueError("Invalid case ID")
            if pool is not None and cpus > pool:
                raise ValueError("Job CPU count exceeds batch pool")
            prepared.append((ident, cfg, cpus, case_key, case_id, payload.get("require_capacity") is True))
        ids = [p[0] for p in prepared]
        if len(ids) != len(set(ids)):
            raise ValueError("Duplicate job IDs in batch")
        with self.lock:
            if self.closing:
                raise RuntimeError("Runner is shutting down")
            new = []
            for ident, cfg, cpus, case_key, case_id, immediate in prepared:
                old = self.get_job(ident)
                if old is not None:
                    if (json.loads((old["path"] / "config.json").read_text()) != cfg or
                        any(old.get(k) != v for k, v in (("batch_id", batch_id), ("pool", pool),
                            ("case_key", case_key), ("case_id", case_id)))):
                        raise ValueError("Job ID already exists with different input")
                else:
                    new.append((ident, cfg, cpus, case_key, case_id, immediate))
            if not new:
                return ids
            if len(self.jobs) + len(new) > MAX_ACTIVE:
                raise RuntimeError("Runner job queue full; wait for an active job to finish")
            if any(p[-1] for p in new):
                self.dispatch_locked()
                if self.gpu_devices:
                    # dispatch_locked ran above, so a queued job means every slot is taken.
                    on_gpu = sum(j.get("gpu") is not None for j in self.jobs.values() if j["state"] in ("starting", "running"))
                    if on_gpu + len(new) > len(self.gpu_devices) * self.gpu_slots:
                        raise RuntimeError("GPU capacity unavailable; try again when a case finishes")
                else:
                    used = sum(j["cpus"] for j in self.jobs.values() if j["state"] in ("starting", "running"))
                    if used + sum(p[2] for p in new) > self.args.max_cpus:
                        raise RuntimeError("CPU capacity unavailable; try again when a case finishes")
            created = []
            try:
                for ident, cfg, cpus, case_key, case_id, immediate in new:
                    path = self.work / ident
                    path.mkdir(mode=0o700)
                    created.append(path)
                    (path / "config.json").write_text(json.dumps(cfg, allow_nan=False))
                    j = {"id": ident, "path": path, "state": "queued", "created": time.monotonic(),
                         "created_at": time.time(), "cancel": threading.Event(), "error": None, "cpus": cpus,
                         "last_contact": time.monotonic(), "name": str(cfg.get("name", ""))[:160],
                         "batch_id": batch_id, "pool": pool, "case_key": case_key, "case_id": case_id}
                    self.persist(j)
                    self.jobs[ident] = j
            except Exception:
                for path in created:
                    self.jobs.pop(path.name, None)
                    shutil.rmtree(path, ignore_errors=True)
                raise
            self.dispatch_locked()
            return ids

    def dispatch_locked(self):
        """Reserve CPUs (CPU engine) or a GPU slot before launching, including jobs in Docker startup."""
        if self.closing:
            return
        active = [j for j in self.jobs.values() if j["state"] in ("starting", "running")]
        free_cpu = self.args.max_cpus - sum(j["cpus"] for j in active)
        for j in list(self.jobs.values()):
            if j["state"] != "queued":
                continue
            if j["cancel"].is_set():
                j.update(state="cancelled", seconds=0, finished_at=time.monotonic())
                self.persist(j)
                self.jobs.pop(j["id"], None)
                continue
            if self.gpu_devices:
                # One slot per device by default: FDTD is memory-bandwidth bound,
                # so concurrent jobs on one GPU only time-slice it. No CPU budget.
                device = self.free_gpu_locked(active)
                if device is None:
                    continue
                j["gpu"] = device
            else:
                batch_used = sum(a["cpus"] for a in active if a.get("batch_id") == j.get("batch_id"))
                if j["cpus"] > free_cpu or (j.get("pool") is not None and batch_used + j["cpus"] > j["pool"]):
                    continue
                free_cpu -= j["cpus"]
            j["state"] = "starting"
            self.persist(j)
            active.append(j)
            threading.Thread(target=self.run_reserved, args=(j,), daemon=True).start()

    def run_reserved(self, j):
        try:
            self.execute(j, j["cpus"])
        finally:
            with self.lock:
                if j["state"] not in TERMINAL:
                    j.update(state="failed", error="Job executor exited without result", seconds=0)
                j["finished_at"] = time.monotonic()
                self.persist(j)
                self.jobs.pop(j["id"], None)
                if j["state"] == "done":
                    self.replace_cached_result(j)
                self.dispatch_locked()

    def replace_cached_result(self, job):
        # A successful rerun replaces the earlier cache for the exact resolved
        # case. Never remove running work, or the last good result on failure.
        if not job.get("case_key") or not (job["path"] / "out/result.json").is_file():
            return
        for path in self.work.iterdir():
            if path.name == job["id"] or path.name in self.jobs:
                continue
            old = self.stored_job(path)
            if (old and old["state"] in TERMINAL and
                    old.get("case_key") == job["case_key"] and
                    old.get("case_id") == job.get("case_id") and
                    old.get("created_at", 0) < job.get("created_at", 0)):
                shutil.rmtree(path, ignore_errors=True)

    def cancel(self, j, reason=None):
        with self.lock:
            self.cancel_locked(j, reason)
            self.dispatch_locked()

    def cancel_locked(self, j, reason=None):
        if j["state"] not in TERMINAL:
            j["cancel"].set()
            j["error"] = reason or j.get("error")
            if j["state"] == "queued":
                j.update(state="cancelled", seconds=0, finished_at=time.monotonic())
                self.persist(j)
                self.jobs.pop(j["id"], None)

    def release_queued(self, j):
        """Atomically release only a job that has never acquired a solver slot."""
        with self.lock:
            if j["state"] == "cancelled" and j.get("error") == "Released for rebalancing":
                return True  # idempotent after a lost response
            if j["state"] != "queued":
                return False
            self.cancel_locked(j, "Released for rebalancing")
            self.dispatch_locked()
            return True

    def purge(self, j):
        with self.lock:
            if j["state"] not in TERMINAL or "finished_at" not in j:
                raise RuntimeError("Only finished jobs can be deleted")
            shutil.rmtree(j["path"])
            self.jobs.pop(j["id"], None)

    def list_jobs(self, case_keys=None):
        with self.lock:
            now = time.monotonic()
            jobs = list(self.jobs.values())
            for path in self.work.iterdir():
                if path.name in self.jobs:
                    continue
                job = self.stored_job(path)
                if job and job["state"] in TERMINAL:
                    jobs.append(job)
            return [{**{k: j.get(k) for k in ("id", "state", "name", "cpus", "case_key", "case_id",
                     "batch_id", "created_at", "error", "gpu")},
                     "last_contact_seconds": round(now-j["last_contact"]),
                     "cancel_requested": j["cancel"].is_set()}
                    for j in jobs if case_keys is None or j.get("case_key") in case_keys]

    def keep_field_data(self):
        """--keep-field-data or RADIATORS_KEEP_FIELD_DATA in the runner's own environment."""
        return bool(getattr(self.args, "keep_field_data", False)) or \
            os.environ.get("RADIATORS_KEEP_FIELD_DATA", "").lower() in ("1", "true", "yes")

    def command(self, j, cpus, name):
        """The solver command, its environment and Popen options for job j."""
        path, device = j["path"], j.get("gpu")
        env = {"OPENEMS_ENGINE": self.engine, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1"}
        if self.keep_field_data():
            env["RADIATORS_KEEP_FIELD_DATA"] = "1"   # debugging: keep OUTPUT/fdtd (hundreds of MB per job)
        if not self.gpu_devices:   # a GPU runner has no CPU allocation: openEMS picks its own host threads
            env["RADIATORS_OPENEMS_THREADS"] = str(cpus)
        if self.executor == "local":
            # No container: needed for Metal, ROCm, and NVIDIA GPU engines on the host.
            # The solver is the openEMS installation the runner itself runs under.
            # It does not get the runner token.
            if device is not None:
                env["RADIATORS_OPENEMS_GPU_DEVICE"] = str(device)
            cmd = [sys.executable, str(ROOT / "antennas/simulate_v2.py"), str(path / "config.json"),
                   "--output", str(path / "out")]
            host = {k: v for k, v in os.environ.items() if k != "RADIATORS_RUNNER_TOKEN"}
            return cmd, dict(env=dict(host, **env), cwd=ROOT, start_new_session=True)
        cmd = self.docker + ["run", "--rm", "--name", name, "--network=none",
              "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only",
              "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m", "--pids-limit=512",
              "--user", f"{os.getuid()}:{os.getgid()}", "--env", "HOME=/tmp"]
        if self.engine == "gpu":
            # NVIDIA container toolkit: the container sees only its device, as index 0.
            cmd += ["--gpus", f"device={device}"]
            env["RADIATORS_OPENEMS_GPU_DEVICE"] = "0"
        for key, value in env.items():
            cmd += ["--env", f"{key}={value}"]
        if not self.gpu_devices:
            cmd += [f"--cpus={cpus}"]
        cmd += ["-v", f"{ROOT}:/work:ro", "-v", f"{path}:/job:rw", "--workdir", "/work",
                self.args.image, "python", "antennas/simulate_v2.py", "/job/config.json", "--output", "/job/out"]
        return cmd, {}

    def stop(self, name, proc):
        """Terminate a running solver and everything it started."""
        if self.executor == "docker":
            self.remove_container(name)
        else:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            if self.executor == "local":
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            proc.kill()
            proc.wait()
        if self.executor == "docker":
            self.remove_container(name)

    def execute(self, j, cpus):
        name = "radiators-remote-" + j["id"]
        path = j["path"]
        cmd, options = self.command(j, cpus, name)
        proc = None
        state, error = "failed", "Job did not complete"
        try:
            with self.lock:
                if j["cancel"].is_set():
                    state, error = "cancelled", None
                    return
                j["state"] = "running"
            with (path / "runner.log").open("wb") as log:
                proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT, **options)
                timeout = self.args.timeout
                deadline = time.monotonic() + timeout if timeout > 0 else None
                while proc.poll() is None:
                    if j["cancel"].is_set() or (deadline is not None and time.monotonic() >= deadline):
                        state = "cancelled" if j["cancel"].is_set() else "failed"
                        error = None if state == "cancelled" else "Runner wall-clock timeout"
                        self.stop(name, proc)
                        return
                    time.sleep(.25)
            if j["cancel"].is_set():
                state, error = "cancelled", None
            elif proc.returncode == 0 and (path / "out/result.json").is_file():
                state, error = "done", None
            else:
                outcome = ("completed without a result file" if proc.returncode == 0
                           else f"exited with code {proc.returncode}")
                error = failure_reason(log_tail(path / "runner.log"),
                    f"Native openEMS {outcome}; inspect log (the solver field data is deleted; start the runner with --keep-field-data to keep it)")
        except Exception as exc:
            error = str(exc)
        finally:
            if proc is not None and proc.poll() is None:
                self.stop(name, proc)
            with self.lock:
                j.update(state=state, error=j.get("error") if state=="cancelled" else error, seconds=time.monotonic()-j["created"])
            # The solver deletes its own field dumps; this covers a job that was killed
            # (cancel, timeout, runner stop) before it could. After the state is final.
            dumps = path / "out" / "fdtd"
            if not self.keep_field_data() and dumps.is_dir() and not dumps.is_symlink():
                shutil.rmtree(dumps, ignore_errors=True)

    def remove_container(self, name):
        try:
            subprocess.run(self.docker+["rm", "-f", name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=15, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass

    def snapshot(self, j):
        with self.lock:
            if j["state"] not in TERMINAL and not j["cancel"].is_set():
                j["last_contact"] = time.monotonic()
            out = {k: j[k] for k in ("id", "state", "error")}
            out["gpu"] = j.get("gpu")
            out["seconds"] = j.get("seconds", time.monotonic()-j["created"])
        out["log"] = log_tail(j["path"] / "runner.log")
        return out

    def share_result(self, j, payload):
        """Publish only on explicit request; template metadata is never executed."""
        with self.lock:
            if j["state"] != "done" or not (j["path"] / "out/result.json").is_file():
                raise RuntimeError("Job has no completed result")
            if not isinstance(payload, dict):
                raise ValueError("Invalid share metadata")
            template = payload.get("editor_template_config")
            resolved = payload.get("editor_resolved_config")
            index = payload.get("editor_case_index", 0)
            if type(index) is not int or not 0 <= index <= 10000:
                raise ValueError("Invalid editor case index")
            if template is not None and (not isinstance(template, dict) or template.get("schema_version") != 2
                    or not isinstance(template.get("geometry"), list) or not isinstance(template.get("materials"), list)):
                raise ValueError("Invalid editor template")
            submitted = json.loads((j["path"] / "config.json").read_text())
            if resolved is not None:
                if not isinstance(resolved, dict):
                    raise ValueError("Invalid resolved editor config")
                # The scheduler alone may override the CPU allocation. All other
                # solver inputs must still correspond to this exact stored job.
                def comparable(cfg):
                    cfg = json.loads(json.dumps(cfg, allow_nan=False))
                    resources = cfg.get("solver", {}).get("resources", {})
                    resources.pop("cpus", None)
                    if not resources:
                        cfg.get("solver", {}).pop("resources", None)
                    return cfg
                if comparable(resolved) != comparable(submitted):
                    raise ValueError("Resolved editor config does not match this job")
            else:
                resolved = submitted
            target = j["path"] / "share.json"
            try:
                secret = json.loads(target.read_text())["secret"]
            except FileNotFoundError:
                secret = secrets.token_hex(32)
            # Keep the same link until revoked; update metadata atomically.
            data = {"secret": secret, "editor_resolved_config": resolved,
                    "editor_case_index": index}
            if template is not None:
                data["editor_template_config"] = template
            tmp = target.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, allow_nan=False))
            tmp.chmod(0o600)
            tmp.replace(target)
            return {"path": "/v1/results/" + j["id"] + secret + ".json"}

    def revoke_share(self, j):
        with self.lock:
            (j["path"] / "share.json").unlink(missing_ok=True)

    def shared_result(self, ident, secret):
        with self.lock:
            j = self.get_job(ident)
            if not j or j["state"] != "done":
                return None
            try:
                data = json.loads((j["path"] / "share.json").read_text())
                if not hmac.compare_digest(data["secret"], secret):
                    return None
            except (OSError, ValueError, KeyError, TypeError):
                return None
            result = self.result(j)
            result.update({k: v for k, v in data.items() if k.startswith("editor_")})
            return result

    def result(self, j):
        with self.lock:
            if j["state"] != "done":
                raise RuntimeError("Job has no completed result")
            path = j["path"] / "out"
            result = json.loads((path / "result.json").read_text())
            if result.get("pec_preview") is True:
                import base64
                dump = path / "PEC_dump.vtp"
                if not dump.is_file() or not 0 < dump.stat().st_size <= 128*1024**2:
                    raise RuntimeError("PEC dump missing or exceeds preview limit")
                result["pec_vtp_base64"] = base64.b64encode(dump.read_bytes()).decode("ascii")
                result["generator"] = "remote native openEMS (" + self.engine + ")"
                return result
            for p in result.get("patterns", []):
                filename = p.get("file", "")
                if not PATTERN.fullmatch(filename):
                    raise ValueError("Invalid pattern filename")
                p["record"] = json.loads((path / filename).read_text())
            result.update(generator="remote native openEMS" + ("" if self.engine == "cpu" else " (GPU)"), seconds=j["seconds"])
            result["postprocessing_incomplete"] = any(not p["record"].get("radiation_valid") for p in result.get("patterns", []))
            return result


_CONN_RESET = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


class RadiatorsHTTPServer(ThreadingHTTPServer):
    """Threaded HTTP server with bounded request threads and safer accept errors."""
    daemon_threads = True
    request_queue_size = 64

    def handle_error(self, request, client_address):
        print(f"Runner HTTP error from {client_address[0]}:{client_address[1]}", flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "RadiatorsRunner/1"

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def handle(self):
        try:
            super().handle()
        except _CONN_RESET:
            pass
        except Exception:
            self.log_error("Unhandled request error", exc_info=True)
            try:
                self._safe_reply(500, {"error": "Internal runner error"})
            except Exception:
                pass

    def log_message(self, fmt, *args):
        message = re.sub(r"/v1/results/[a-f0-9]{96}\.json", "/v1/results/[redacted].json", fmt % args)
        print("%s - - [%s] %s" % (self.address_string(), self.log_date_time_string(), message), flush=True)

    def response_headers(self, code, size):
        self.send_response(code)
        origin = self.headers.get("Origin")
        if origin and origin in self.server.runner.args.origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            if self.headers.get("Access-Control-Request-Private-Network") == "true":
                self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(size))
        self.end_headers()

    def _safe_reply(self, code, payload):
        data = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
        self.response_headers(code, len(data))
        self.wfile.write(data)

    def reply(self, code, payload):
        try:
            self._safe_reply(code, payload)
        except _CONN_RESET:
            pass

    def origin_ok(self):
        origin = self.headers.get("Origin")
        return not origin or origin in self.server.runner.args.origin

    def do_OPTIONS(self):
        if not self.origin_ok():
            self.log_error("CORS denied: origin %r not in configured origins", self.headers.get("Origin"))
            return self.response_headers(403, 0)
        self.response_headers(204, 0)

    def auth_error(self):
        # Never log credentials, only why authentication failed.
        if not self.origin_ok():
            self.log_error("CORS denied: origin %r not in configured origins", self.headers.get("Origin"))
            return "Origin not allowed by runner"
        if getattr(self.server.runner.args, "demo", False):
            return None   # --demo: no token; the origin check above still applies to browsers
        header = self.headers.get("Authorization", "")
        if not header:
            return "Authorization header missing (check reverse proxy)"
        parts = header.split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return "Authorization must use Bearer token"
        if not hmac.compare_digest(parts[1].strip().encode(), self.server.runner.args.token.encode()):
            return "Invalid bearer token (check running service configuration)"
        return None

    def handle_api(self, method):
        runner = self.server.runner
        path = urlsplit(self.path).path
        shared = SHARE_PATH.fullmatch(path)
        if method == "GET" and shared:
            # This capability grants read access to one explicitly shared job,
            # not the runner API. Keep the normal browser origin restriction.
            if not self.origin_ok():
                return self.reply(403, {"error": "Origin not allowed by runner"})
            try:
                result = runner.shared_result(shared[1], shared[2])
                return self.reply(200, result) if result is not None else self.reply(404, {"error": "Unknown or revoked share"})
            except (OSError, ValueError, RuntimeError):
                return self.reply(404, {"error": "Unknown or revoked share"})
        error = self.auth_error()
        if error:
            self.log_error("Request denied: %s", error)
            return self.reply(403, {"error": error})
        runner = self.server.runner
        path = urlsplit(self.path).path
        try:
            if method == "GET" and path == "/v1/health":
                return self.reply(200, {"api_version": 1,
                    "engine": "native openEMS" + ("" if runner.engine == "cpu" else " (GPU)"),
                    "engine_type": runner.engine, "devices": runner.gpu_status(), "demo": bool(getattr(runner.args, "demo", False)),
                    **runner.capacity(), **runner.queue_status(), "host": runner.host_specs(), "parallel_jobs": True, "memory_limit": False, "max_memory_gib": None,
                    "max_cells": None, "max_timesteps": runner.args.max_timesteps,
                    "lease_timeout": None, "job_listing": True, "immediate_start": True,
                    "detached_jobs": True, "batch_submission": True, "persistent_jobs": True, "release_queued": True,
                    "result_sharing": True, "pec_preview": True})
            if method == "GET" and path == "/v1/jobs":
                keys = parse_qs(urlsplit(self.path).query).get("case_key")
                return self.reply(200, {"jobs": runner.list_jobs(set(keys) if keys else None)})
            if method == "POST" and path == "/v1/batches":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BATCH_BODY:
                    return self.reply(413, {"error": "Invalid batch size"})
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict) or payload.get("id") is None:
                    raise ValueError("Batch ID required")
                ids = runner.submit_many(payload.get("jobs"), payload["id"], payload.get("pool"))
                return self.reply(202, {"ids": ids})
            if method == "POST" and path == "/v1/jobs":
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BODY:
                    return self.reply(413, {"error": "Invalid request size"})
                ident = runner.submit(json.loads(self.rfile.read(length)))
                return self.reply(202, {"id": ident})
            release = re.fullmatch(r"/v1/jobs/([a-f0-9]{32})/release-queued", path)
            if method == "POST" and release:
                with runner.lock:
                    j = runner.get_job(release[1])
                if not j:
                    return self.reply(404, {"error": "Unknown or expired job"})
                if not runner.release_queued(j):
                    return self.reply(409, {"error": "Job is no longer queued"})
                return self.reply(200, {"id": j["id"], "released": True})
            share = re.fullmatch(r"/v1/jobs/([a-f0-9]{32})/share", path)
            if share:
                with runner.lock:
                    j = runner.get_job(share[1])
                    if not j:
                        return self.reply(404, {"error": "Unknown or expired job"})
                    if method == "DELETE":
                        runner.revoke_share(j)
                        return self.reply(200, {"revoked": True})
                    if method == "POST":
                        length = int(self.headers.get("Content-Length", "0"))
                        if not 0 <= length <= MAX_SHARE_BODY:
                            return self.reply(413, {"error": "Share metadata too large"})
                        payload = json.loads(self.rfile.read(length)) if length else {}
                        return self.reply(200, runner.share_result(j, payload))
                return self.reply(405, {"error": "Method not supported"})
            m = re.fullmatch(r"/v1/jobs/([a-f0-9]{32})(/result)?", path)
            if not m:
                return self.reply(404, {"error": "Unknown endpoint"})
            with runner.lock:
                j = runner.get_job(m[1])
            if not j:
                return self.reply(404, {"error": "Unknown or expired job"})
            if method == "GET" and m[2]:
                return self.reply(200, runner.result(j))
            if method == "GET":
                return self.reply(200, runner.snapshot(j))
            if method == "DELETE" and m[2]:
                runner.purge(j)
                return self.reply(200, {"id": j["id"], "deleted": True})
            if method == "DELETE" and not m[2]:
                runner.cancel(j)
                return self.reply(202, {"id": j["id"], "cancel_requested": True})
            return self.reply(405, {"error": "Method not supported"})
        except (ValueError, TypeError, KeyError, OverflowError) as exc:
            return self.reply(400, {"error": str(exc)})
        except RuntimeError as exc:
            return self.reply(409, {"error": str(exc)})
        except (OSError, json.JSONDecodeError) as exc:
            return self.reply(500, {"error": str(exc)})

    def do_GET(self): self.handle_api("GET")
    def do_POST(self): self.handle_api("POST")
    def do_DELETE(self): self.handle_api("DELETE")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bind", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--tls-cert", type=Path)
    p.add_argument("--tls-key", type=Path)
    p.add_argument("--allow-insecure-http", action="store_true", help="Plain HTTP on non-loopback (dev/LAN only)")
    p.add_argument("--origin", action="append", default=[], help="Allowed editor origin; repeat as needed")
    p.add_argument("--demo", action="store_true",
                   help="Demo mode: accept requests without an access token. Anyone who can reach the port can run jobs")
    p.add_argument("--image", default="radiators-openems:ci")
    p.add_argument("--engine", choices=ENGINES, default="cpu",
                   help="openEMS engine: cpu, gpu (CUDA/HIP/Metal build) or gpu-reference (GPU code path on the CPU)")
    p.add_argument("--executor", choices=("docker", "local"), default="docker",
                   help="docker: sandboxed container; local: run the solver of the installation the runner uses")
    p.add_argument("--gpu-devices", type=int, default=0, help="GPU count (0 = detect with nvidia-smi)")
    p.add_argument("--gpu-slots", type=int, default=1, help="Concurrent jobs per GPU")
    p.add_argument("--max-cpus", type=int, default=min(os.cpu_count() or 2, 16))
    p.add_argument("--max-memory-gib", type=float, help=argparse.SUPPRESS)  # legacy CLI; ignored
    p.add_argument("--max-cells", type=int, help=argparse.SUPPRESS)  # legacy CLI; ignored
    p.add_argument("--keep-field-data", action="store_true",
                   help="Keep each job's solver field dumps (hundreds of MB); by default they are deleted once the results are written")
    p.add_argument("--max-timesteps", type=int, default=2000000)
    p.add_argument("--timeout", type=int, default=0, help="Optional job wall-clock timeout in seconds (0 = unlimited)")
    p.add_argument("--retain", type=int, default=4)
    p.add_argument("--lease-timeout", type=int, help=argparse.SUPPRESS)  # legacy; ignored
    p.add_argument("--work-dir", type=Path, default=Path.home()/".local/state/radiators-runner/jobs")
    args = p.parse_args()
    args.token = os.environ.get("RADIATORS_RUNNER_TOKEN", "")
    if (len(args.token) < 24 and not args.demo) or not args.origin or args.retain < 1 or args.timeout < 0:
        p.error("Set RADIATORS_RUNNER_TOKEN (at least 24 chars; not needed with --demo), --origin, positive --retain and nonnegative --timeout")
    if bool(args.tls_cert) != bool(args.tls_key):
        p.error("TLS requires both --tls-cert and --tls-key")
    if not args.tls_cert and args.bind not in ("127.0.0.1", "localhost") and not args.allow_insecure_http:
        p.error("Plain HTTP may only bind loopback; use TLS, an HTTPS reverse proxy, or --allow-insecure-http")
    if not (1 <= args.port <= 65535 and args.max_cpus >= 1 and args.max_timesteps >= 1):
        p.error("Invalid runner resource limits or port")
    tls = None
    if args.tls_cert:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_cert_chain(args.tls_cert, args.tls_key)
    if args.engine == "gpu" and args.executor == "docker" and not args.gpu_devices and not detect_gpus():
        p.error("No NVIDIA GPU found for Docker; use --gpu-devices N, or --executor local for AMD/Apple GPUs")
    if args.engine == "gpu-reference" and args.executor == "docker":
        p.error("gpu-reference needs a solver build with the GPU engine; use --executor local")
    if args.gpu_devices < 0 or args.gpu_slots < 1:
        p.error("Invalid GPU settings")
    docker = None
    if args.executor == "docker":
        docker = docker_command()
        subprocess.run(docker+["image", "inspect", args.image], check=True, stdout=subprocess.DEVNULL)
    work = args.work_dir.expanduser().resolve()
    work.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (work / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        runner = Runner(args, docker, work)
        with runner.lock:
            runner.dispatch_locked()
        faulthandler.register(signal.SIGUSR1, file=sys.stderr, all_threads=True)
        with RadiatorsHTTPServer((args.bind, args.port), Handler) as http:
            http.runner = runner
            if tls:
                http.socket = tls.wrap_socket(http.socket, server_side=True)
            def terminate(signum, frame):
                raise KeyboardInterrupt
            signal.signal(signal.SIGTERM, terminate)
            scheme = "https" if tls else "http"
            print(f"Radiators runner listening on {scheme}://{args.bind}:{args.port}", flush=True)
            if args.demo:
                print(f"DEMO MODE: no access token is required. Anyone who can reach {scheme}://{args.bind}:{args.port} can run simulations on this host and read every result.", flush=True)
            try:
                http.serve_forever()
            except KeyboardInterrupt:
                pass
            finally:
                with runner.lock:
                    runner.closing = True
                    for j in runner.jobs.values():
                        if j["state"] in ("starting", "running"):
                            j["error"] = "Runner stopped during simulation; rerun this case"
                            j["cancel"].set()
                deadline = time.monotonic()+45
                while time.monotonic()<deadline:
                    with runner.lock:
                        if all(j["state"] not in ("starting", "running") for j in runner.jobs.values()):
                            break
                    time.sleep(.25)


if __name__ == "__main__":
    main()
