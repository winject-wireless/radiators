# Remote openEMS runner

A clone is sufficient to install and start the native solver service. Requires
Linux (or WSL2), Bash, Python 3.10+ and a working Linux Docker daemon. No pip
packages or compiler installation on the host are needed. Docker builds the
native C++ solver image on first use; subsequent launches reuse it.

## Start

From the repository root:

```bash
./run-remote.sh
```

This creates private settings and a random access token in
`~/.config/radiators-runner/config.json` (or under XDG_CONFIG_HOME), builds
the image if missing, verifies the Python bindings, and starts the runner.
Use a second terminal to retrieve the token:

```bash
./run-remote.sh --print-token
```

In the editor open the Runners tab, choose Add remote runner, enter
http://localhost:8765 if the browser is on the same host, paste the token,
and select Test connection. Browser/OS local-network permission may be
required. From another device use the HTTPS address described below.

Optional commands:

```bash
./run-remote.sh --init          # create settings only
./run-remote.sh --check         # build/reuse image and test native imports
./run-remote.sh --rebuild       # rebuild and start
./run-remote.sh --cpu           # CPU solver in Docker (default engine)
./run-remote.sh --gpu           # GPU solver on host openEMS (local executor)
./run-remote.sh --demo          # accept requests without an access token (see below)
```

### Demo mode

`--demo` starts a runner that needs no access token: leave the token empty in
the editor's Runners tab and it connects (its card says "Demo runner, no
token"). It is meant for a public demonstration or a closed lab network. The
origin check still applies to browsers (`origins` in the settings), but a
non-browser client sends no origin, so **anyone who can reach the port can run
simulations on the host and read every job's result**. Use it only on loopback,
behind a firewall or a reverse proxy that does its own access control, and keep
CPU or GPU limits modest and clean up finished job directories manually. `--demo` applies to that run only and
is never written to the settings (`"demo": true` there is honoured if you add it
by hand).
`/v1/health` reports `"demo": true`. A runner that wants a token is tried once
without one; the editor then says it needs a token and stops asking until you
use Test connection or change the URL.

Use `--config PATH` for a second runner (separate token and port). On first
setup, pass `--init` with `--cpu` or `--gpu` so the written settings match the
engine; use `--port` to set the listen port (for example `8766` for a CPU
instance while the GPU runner keeps `8765`):

```bash
./run-remote.sh --init --gpu --config ~/.config/radiators-runner-gpu/config.json
./run-remote.sh --init --cpu --config ~/.config/radiators-runner-cpu/config.json --port 8766
```

Run each with the same flags and `--config` as at init. In the editor add two
remote runners (different URLs/ports and tokens).

Settings are independent of the checkout so git pull does not reset the
token. Edit the JSON to change CPU cap, job timeout, port and origins.
New runner configurations default to `"timeout": 0` (unlimited wall-clock runtime).
Positive values specify an optional limit in seconds. Existing configurations keep
their explicit timeout: to remove the old one-hour limit, set `"timeout": 0`
in the private configuration and restart the runner after active jobs finish.
Manual cancellation and the solver's own stopping criteria still apply.
The default cap is up to 16 logical CPUs, scaled down for smaller hosts.
The remote editor exposes only ncpu_per_job (not for a GPU runner: see [GPU engine](#gpu-engine)). Authenticated health reports ncpu (server max_cpus) and free_cpu (unallocated CPU slots, including startup reservations); the editor polls these values. The browser runner retains its local pool control. The access token survives refresh in tab-scoped session storage, scoped to the runner URL, and is not exported in projects. Docker has no per-job RAM or swap cap. Existing max_memory_gib settings are ignored, and solver.resources.memory_gib remains native CI metadata. The runner has no independent mesh cell ceiling: the submitted project's `mesh.max_cells` remains the native solver budget, and health reports `max_cells: null`. Existing runner `max_cells` settings and `--max-cells` flags are ignored. Host RAM exhaustion can terminate openEMS or affect other workloads.
Do not commit or share the token. The token gives access to all jobs.

## Run artifacts

The Runners tab displays host specifications and available resources; matching
queued, running and completed cases recover automatically across enabled,
connected runners, using the highest priority for duplicates. Finished jobs
do not consume queue capacity and have no automatic age/count retention limit.
The job directory is the cache: the runner keeps only live scheduling state
in memory and reads completed metadata from each job directory. Successful
reruns replace older stored copies of the same exact resolved case on that host.
Failed or cancelled reruns do not erase a previous successful result.

For manual cleanup on the deployment, inspect the configured `work_dir`
(default `~/.local/state/radiators-runner/jobs`). Each job is a directory with
`state.json`, input and artifacts. Remove only completed/failed/cancelled
directories; stop the runner first if cleaning up active work. No database or
browser server-job management page is required. Older runner builds should be
updated to obtain the new cache behavior.


A finished job keeps only what the editor reads: `result.json`, the `pattern_*Hz.json`
files, `geometry.xml` and `runner.log` (about 150 KB for a small helix). The solver's
own working directory `out/fdtd` is deleted as soon as the results are written: it
holds the near-field box dumps (`nf2ff_E_*.h5` and `nf2ff_H_*.h5`, the complex E and H
fields on the six faces of the NF2FF box for every pattern frequency) that only feed the
far-field post-processing, 260 MB for the same helix. They are deleted whether the run
succeeds, fails, is cancelled or times out. To keep them for every job (for example to
inspect a failing run), start the runner with `--keep-field-data` (or
`"keep_field_data": true` in the settings). For a direct run use
`antennas/simulate_v2.py --keep-field-data` (or `antennas/simulate.py --keep-field-data`),
or set `RADIATORS_KEEP_FIELD_DATA=1`. In-repo tools such as `scripts/convergence.py` and
`scripts/yagi_mesh/` read only `result.json`, so they do not need the dumps.

## GPU engine

openEMS has a GPU engine (`--engine=gpu`: CUDA through nvcc, AMD ROCm/HIP, and
Metal on macOS). The runner selects it with two settings in the private
`config.json` (or `./run-remote.sh --engine gpu --executor local`):

| Setting | Values | Meaning |
|---|---|---|
| `engine` | `cpu` (default), `gpu`, `gpu-reference` | `gpu-reference` runs the GPU engine's host path with a CPU backend, to test a setup without a GPU |
| `executor` | `docker` (default), `local` | `local` runs `antennas/simulate_v2.py` with the openEMS installation of the runner's own Python environment: required for Metal and ROCm, for NVIDIA GPU engines without Docker, and for hosts without Docker |
| `gpu_devices` | `0` = detect with `nvidia-smi` | number of GPUs jobs can use |
| `gpu_slots` | `1` | concurrent jobs per GPU |

Each job is pinned to one device for its whole run and waits in the queue while
every device is full. One job per GPU is the default: FDTD time-stepping is
memory-bandwidth bound, so two jobs on one GPU only time-slice it. A GPU
runner has no CPU allocation: jobs are scheduled on GPU slots only, `max_cpus`
and a job's `cpus` do not apply, no CPU limit is set on the solver (openEMS
chooses its own host threads for meshing and the NF2FF far field) and
`/v1/health` reports `slots` / `free_slots` instead of `ncpu` / `free_cpu`.
The device list, with free slots (and NVIDIA memory), is in `GET /v1/health`
under `devices`; `GET /v1/jobs` shows each job's `gpu`. In the editor a GPU
runner's card shows its GPU slots and has no `ncpu_per_job`. Because openEMS
is not limited to a number of host threads, several jobs at once (`gpu_slots` above 1, or several
GPUs) can use every host core while meshing; do not share the host with a busy
CPU runner unless you accept that. openEMS checks that the
mesh fits the device before it starts and the job fails with its message if not.

With `executor: docker` and `engine: gpu` the container gets
`--gpus device=N` (NVIDIA container toolkit), so the solver image must be built
with a CUDA compiler. The default image is not. For Metal, ROCm, or a host
openEMS GPU build without Docker, use `executor: local` (below): the GPU is
reached through the host driver. The local executor has no container sandbox:
run it only on a trusted host. Test without a GPU:

```bash
./run-remote.sh --engine gpu-reference --executor local
```

### Local NVIDIA build (no Docker)

The local executor runs openEMS from the Python environment that starts the
runner. To build openEMS with its CUDA backend into `~/opt/openEMS` (Ubuntu
24.04, CUDA toolkit installed, CMake 3.24 or newer):

```bash
sudo apt-get install -y build-essential libhdf5-dev libtinyxml-dev libboost-all-dev libvtk9-dev
# HIP headers for NVIDIA (no ROCm install): unpack hip-dev and hip-runtime-nvidia
# from https://repo.radeon.com/rocm/apt/7.2.4 (pool/main/h/) into ~/opt/hip
git clone --recursive https://github.com/thliebig/openEMS-Project.git && cd openEMS-Project
P=~/opt/openEMS
for m in fparser CSXCAD openEMS; do
  extra=(); [ $m = openEMS ] && extra=(-DENABLE_HIP=ON -DOPENEMS_HIP_AS_CUDA=ON -DROCM_PATH=$HOME/opt/hip)
  cmake -S $m -B $m/build -DCMAKE_INSTALL_PREFIX=$P -DFPARSER_ROOT_DIR=$P -DCSXCAD_ROOT_DIR=$P "${extra[@]}"
  cmake --build $m/build -j && cmake --install $m/build
done
python3 -m venv $P/venv && . $P/venv/bin/activate
pip install numpy cython h5py matplotlib setuptools setuptools-scm
CSXCAD_INSTALL_PATH=$P OPENEMS_INSTALL_PATH=$P pip install --no-build-isolation ./CSXCAD/python ./openEMS/python
```

The openEMS configure step must report `HIP GPU backend enabled as CUDA
sources`; it builds for the GPU of the build machine. Then start the runner from
that environment:

```bash
. ~/opt/openEMS/venv/bin/activate && ./run-remote.sh --engine gpu --executor local
```

On WSL 2 the Windows NVIDIA driver provides the GPU; `nvidia-smi` is found in
`/usr/lib/wsl/lib` when it is not on PATH. On an RTX 4070 the shipped dipole
fixture refined to 3.8 M cells runs at about 8300 MCells/s on the GPU against
2300 MCells/s on the 16-thread CPU engine, with complex S11 equal to 3e-8.
## Connect from another machine or Android

Default bind is loopback. A browser loading the HTTPS hosted editor cannot
reliably connect to an unencrypted LAN IP. Use a trusted HTTPS endpoint.

Option A: put a reverse proxy (for example Caddy) on the runner host, using
a hostname/certificate trusted by the client. Example Caddyfile (replace
the example hostname with your own DNS name):

```caddyfile
runner.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

Leave the runner bound to 127.0.0.1. Enter https://runner.example.com in
the editor. Restrict access to your LAN/VPN where possible; the reverse
proxy and DNS/certificate setup are not installed automatically.

Option B: if you already have a certificate and private key trusted by
the client, set bind to 0.0.0.0 and tls_cert / tls_key to their absolute
paths in config.json, then restart. Connect to the HTTPS hostname and
configured port.

Option C (trusted LAN / local dev only): set bind to 0.0.0.0 and
`allow_insecure_http` to true in config.json, then restart. The runner
listens in plain HTTP on all interfaces; use only on a network you trust.
The hosted HTTPS editor still cannot call an HTTP LAN endpoint (mixed
content); serve the editor over HTTP on the same LAN or use HTTPS above.

Set origins to the exact origin of your editor (scheme + host + port,
not the path); the hosted editor uses https://winject-wireless.github.io.
An Android WebView or different deployment may require a different origin.

## Run at boot (optional)

With systemd available (including WSL2 with systemd enabled), install user
units under `~/.config/systemd/user/`. Templates live in
`packaging/systemd/user/` (`radiators-runner-gpu.service` and
`radiators-runner-cpu.service`): copy one, replace `CHECKOUT` with your
absolute repository path, and ensure the `--config` paths exist (create with
`./run-remote.sh --init --gpu` / `--init --cpu` as above). The GPU unit needs a
host openEMS build in the Python environment that starts the service; the CPU
unit needs Docker access.

```bash
mkdir -p ~/.config/systemd/user
cp packaging/systemd/user/radiators-runner-cpu.service ~/.config/systemd/user/
# edit CHECKOUT in the unit file, then:
systemctl --user daemon-reload
systemctl --user enable --now radiators-runner-cpu
journalctl --user -u radiators-runner-cpu -f
```

Enable `radiators-runner-gpu.service` as well if both runners should start at
boot (use different ports and tokens).

For startup before login, enable lingering for the service user if supported
and appropriate. Stop the service before git pull; restart afterwards.
A Ctrl+C or SIGTERM requests cancellation of active containers; queued jobs remain on disk for the next runner start.
Send SIGUSR1 to dump Python thread stacks to stderr (for example
`kill -USR1 $(pgrep -f remote_runner.py)` while following journal output); this
does not stop the service.

## Limits and verification

Remote jobs are detached from browser connections. The runner dispatches the entire accepted sweep within the aggregate CPU budget (legacy clients may supply a per-batch CPU pool). The authenticated GET /v1/jobs endpoint lists jobs directly from the filesystem and live scheduler. The editor queries only matching resolved case keys with repeated `case_key` parameters. POST /v1/batches accepts an ID and array of job submissions; legacy pool is optional. Repeating the same job IDs and inputs is idempotent. DELETE /v1/jobs/{id} cancels a job; DELETE /v1/jobs/{id}/result deletes a finished job and its stored data. Browser polling is observational only; legacy lease_timeout settings are ignored. Results, queued inputs and job metadata remain in ~/.local/state/radiators-runner/jobs (configurable via work_dir). Completed and queued jobs survive service restart; interrupted running jobs must be rerun. The runner accepts up to 64 outstanding jobs, with no total retained-record limit. The legacy `retain` setting is ignored; manually delete unwanted finished directories to reclaim space. An optional runner wall-clock timeout is separate from solver convergence and timestep limits; zero disables it. Native solver output is rendered
in the existing viewer; remote diagnostic plots and PEC export are not yet
implemented. Docker enforces CPU quotas, but there is no per-job RAM cap or separate
output-disk quota. Run on a trusted machine with sufficient disk space.

```bash
python3 -m unittest discover -s scripts -p test_remote_runner.py
```

These are API/config tests using a fake job executor, not an electromagnetic
simulation. For a real smoke test, run a small dipole from the editor and
compare S11 and radiation against Browser mode. The solver image can be
reused if it has already been restored by the repository's existing CI.

### Share completed results

Authenticated `POST /v1/jobs/<id>/share` explicitly publishes a completed job. Optional JSON fields `editor_template_config`, `editor_resolved_config`, and `editor_case_index` preserve the editor template (metadata only; never executed by the runner). The response contains a relative `path` for `GET /v1/results/<capability>.json`, which requires no runner token. The capability is a job ID plus a cryptographically random 256-bit secret; there is no public listing. Browser origins still need to be allowed. Repeating the share request preserves its URL; authenticated `DELETE /v1/jobs/<id>/share` revokes it. Share metadata lives in the job directory and survives restart, but deleting or replacing that cached job invalidates the link. The editor's Share case action confirms disclosure before publishing. A link contains only the selected case result, even when the template defines a sweep. Cases on other runners are not published or fetched implicitly. Use Download sweep ZIP for a complete multi-runner sweep and host that ZIP at a shareable URL. Public links require HTTPS and must be treated as secrets; configure reverse-proxy access logs to redact the capability URL. Demo runners retain their existing unauthenticated API semantics. Update and restart the runner service to enable these endpoints.
