#!/usr/bin/env python3
"""Run configs on a radiators remote runner (scripts/remote_runner.py) and save the results.

  export RADIATORS_RUNNER_URL=https://host/openems   RADIATORS_RUNNER_TOKEN=...
  python3 remote.py --out <dir> r3.json r3_sym.json r25.json

For each config: POST /v1/jobs, poll until done, GET /result, write
<dir>/run_<stem>/{case_config.json,result.json}. result.json keeps the far-field records
inline (patterns[].record), which scripts/validate_results.py reads. The token comes only from
the environment; it is never printed or written. The runner runs antennas/simulate_v2.py from
ITS checkout, so a config cannot carry a grid override (drive.py --lines).
Then:  python3 zin.py <dir>/run_*     and     python3 ../validate_results.py <dir>
"""
import argparse, json, os, re, sys, time, uuid
from pathlib import Path
from urllib import request, error

p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
p.add_argument("configs", nargs="+", type=Path)
p.add_argument("--out", type=Path, required=True)
p.add_argument("--url", default=os.environ.get("RADIATORS_RUNNER_URL"))
p.add_argument("--poll", type=float, default=15)
a = p.parse_args()
token = os.environ.get("RADIATORS_RUNNER_TOKEN", "").strip()
if not a.url or not token:
    sys.exit("set RADIATORS_RUNNER_URL and RADIATORS_RUNNER_TOKEN")
base = a.url.rstrip("/")

def call(path, method="GET", body=None, timeout=60):
    req = request.Request(base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                          headers={"Authorization": "Bearer " + token, **({"Content-Type": "application/json"} if body is not None else {})})
    try:
        with request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:300]
        sys.exit(f"HTTP {e.code} on {method} {path}: {detail}")

jobs = {}
for path in a.configs:
    cfg = json.loads(path.read_text())
    job = uuid.uuid4().hex
    call("/v1/jobs", "POST", {"id": job, "config": cfg})
    jobs[path.stem] = {"id": job, "config": cfg, "state": "submitted"}
    print(f"submitted {path.stem} as {job}", flush=True)

progress = re.compile(r"Timestep:\s*(\d+).*?Energy:.*?\(\s*(-?\s*[\d.]+)\s*dB\)")
pending = set(jobs)
while pending:
    time.sleep(a.poll)
    for name in sorted(pending):
        j = jobs[name]
        s = call("/v1/jobs/" + j["id"])
        m = None
        for m in progress.finditer(s.get("log", "")):
            pass
        note = f"ts {m[1]}, {m[2]} dB" if m else ""
        if s["state"] != j["state"] or note != j.get("note"):
            print(f"{time.strftime('%H:%M:%S')} {name}: {s['state']} {note} ({s.get('seconds', 0):.0f} s)", flush=True)
        j["state"], j["note"] = s["state"], note
        if s["state"] in ("failed", "cancelled"):
            print(f"{name}: {s['state']}: {s.get('error')}\n--- log tail\n{s.get('log', '')[-1500:]}", file=sys.stderr)
            pending.discard(name)
        elif s["state"] == "done":
            result = call("/v1/jobs/" + j["id"] + "/result", timeout=600)
            folder = a.out / f"run_{name}"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "case_config.json").write_text(json.dumps(j["config"], indent=2))
            (folder / "result.json").write_text(json.dumps(result))
            print(f"saved {folder}/result.json", flush=True)
            pending.discard(name)
sys.exit(0 if all(j["state"] == "done" for j in jobs.values()) else 1)
