#!/usr/bin/env python3
"""Initialize and start a remote radiators runner from a checkout (stdlib only)."""
import argparse
import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys

from restore_openems_image import docker_command

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PATH = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "radiators-runner" / "config.json"


def defaults():
    try:
        cpus = len(os.sched_getaffinity(0))
    except AttributeError:
        cpus = os.cpu_count() or 2
    return {
        "token": secrets.token_urlsafe(32),
        "bind": "127.0.0.1", "port": 8765,
        "origins": ["https://winject-wireless.github.io", "http://localhost:8080"],
        "image": "radiators-openems:ci",
        "engine": "cpu", "executor": "docker", "gpu_devices": 0, "gpu_slots": 1,
        "max_cpus": max(1, min(cpus, 16)),
        "max_timesteps": 2000000,
        "timeout": 0, "retain": 4, "work_dir": str(Path.home()/".local/state/radiators-runner/jobs"), "tls_cert": "", "tls_key": "",
    }


def load_config(path):
    path = path.expanduser()
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as f:
            json.dump(defaults(), f, indent=2)
            f.write("\n")
        print("Created private runner configuration: " + str(path), file=sys.stderr)
    if not path.is_file() or path.is_symlink():
        raise ValueError("Configuration must be a regular non-symlink file")
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("Configuration contains a secret; run chmod 600 " + str(path))
    cfg = json.loads(path.read_text())
    if not isinstance(cfg, dict) or not isinstance(cfg.get("token"), str) or len(cfg["token"]) < 24:
        raise ValueError("Configuration token must be at least 24 characters")
    if not isinstance(cfg.get("origins"), list) or not cfg["origins"] or any(not isinstance(x, str) or not x for x in cfg["origins"]):
        raise ValueError("Configure at least one exact editor origin")
    if cfg.get("engine", "cpu") not in ("cpu", "gpu", "gpu-reference"):
        raise ValueError("engine must be cpu, gpu or gpu-reference")
    if cfg.get("executor", "docker") not in ("docker", "local"):
        raise ValueError("executor must be docker or local")
    if not isinstance(cfg.get("demo", False), bool):
        raise ValueError("demo must be true or false")
    cfg.setdefault("timeout", 0)
    if type(cfg["timeout"]) is not int or cfg["timeout"] < 0:
        raise ValueError("timeout must be a nonnegative integer in seconds (0 = unlimited)")
    return cfg


def server_command(cfg):
    cmd = [sys.executable, str(ROOT / "scripts/remote_runner.py")]
    for key in ("bind", "port", "image", "max_cpus", "max_timesteps", "timeout", "retain",
                "engine", "executor", "gpu_devices", "gpu_slots"):
        if key in cfg:
            cmd += ["--" + key.replace("_", "-"), str(cfg[key])]
    if cfg.get("work_dir"):
        cmd += ["--work-dir", str(Path(cfg["work_dir"]).expanduser().resolve())]
    for origin in cfg["origins"]:
        cmd += ["--origin", origin]
    if cfg.get("demo"):
        cmd += ["--demo"]
    for key in ("tls_cert", "tls_key"):
        if cfg.get(key):
            cmd += ["--" + key.replace("_", "-"), str(Path(cfg[key]).expanduser().resolve())]
    if cfg.get("keep_field_data"):
        cmd += ["--keep-field-data"]
    if cfg.get("allow_insecure_http"):
        cmd += ["--allow-insecure-http"]
    return cmd


def apply_cli_overrides(cfg, args):
    """Apply --cpu/--gpu/--engine/--executor/--port without writing settings."""
    if args.cpu:
        cfg["engine"] = "cpu"
        cfg["executor"] = "docker"
    elif args.gpu:
        cfg["engine"] = "gpu"
        cfg["executor"] = "local"
    elif args.engine:
        cfg["engine"] = args.engine
    if args.executor and not args.cpu and not args.gpu:
        cfg["executor"] = args.executor
    if args.port is not None:
        cfg["port"] = args.port
    if args.demo:
        cfg["demo"] = True
    return cfg


def save_config(path, cfg):
    path = path.expanduser()
    with path.open("w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")


def ensure_image(cfg, rebuild=False):
    if cfg.get("executor", "docker") != "docker":
        print("Local executor: using the openEMS installation of this Python environment", flush=True)
        if subprocess.run([sys.executable, "-c", "import openEMS, CSXCAD, numpy"]).returncode:
            raise RuntimeError(sys.executable + " cannot import openEMS: activate the Python environment "
                               "of your openEMS build before starting the runner")
        return
    docker = docker_command()
    image = cfg["image"]
    if not rebuild and subprocess.run(docker+["image", "inspect", image], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
        print("Using existing solver image: " + image, flush=True)
    else:
        print("Building native openEMS solver image: " + image, flush=True)
        subprocess.run(docker+["build", "-t", image, "-f", str(ROOT/"docker/openems/Dockerfile"), str(ROOT)], check=True)
    subprocess.run(docker+["run", "--rm", "--network=none", image, "python", "-c",
        "import openEMS, CSXCAD, numpy; print('Native openEMS imports OK')"], check=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--config", type=Path, default=DEFAULT_PATH)
    options = p.add_mutually_exclusive_group()
    options.add_argument("--init", action="store_true", help="Create private settings without starting Docker")
    options.add_argument("--print-token", action="store_true", help="Display token locally for editor setup")
    options.add_argument("--check", action="store_true", help="Build/reuse image and verify imports, then exit")
    options.add_argument("--rebuild", action="store_true", help="Rebuild image, verify and start")
    engine = p.add_mutually_exclusive_group()
    engine.add_argument("--cpu", action="store_true",
                        help="CPU engine in Docker (shorthand for --engine cpu --executor docker)")
    engine.add_argument("--gpu", action="store_true",
                        help="GPU engine on host openEMS (shorthand for --engine gpu --executor local)")
    engine.add_argument("--engine", choices=("cpu", "gpu", "gpu-reference"), help="Override the configured openEMS engine")
    p.add_argument("--executor", choices=("docker", "local"), help="Override the configured executor")
    p.add_argument("--port", type=int, help="Override the listen port in settings for this run")
    p.add_argument("--demo", action="store_true", help="Demo mode: accept requests without an access token (anyone who can reach the port can run jobs)")
    args = p.parse_args()
    try:
        cfg = load_config(args.config)
        apply_cli_overrides(cfg, args)
        if args.print_token:
            print(cfg["token"])
            return
        if args.init:
            # --demo is never saved: an unauthenticated runner must be asked for each time.
            if args.cpu or args.gpu or args.engine or args.executor or args.port is not None:
                save_config(args.config, cfg)
            print(args.config.expanduser())
            return
        cmd = server_command(cfg)
        ensure_image(cfg, args.rebuild)
        if args.check:
            return
        env = dict(os.environ, RADIATORS_RUNNER_TOKEN=cfg["token"])
        print("Starting runner in DEMO mode: no access token is required." if cfg.get("demo")
              else "Starting runner; use ./run-remote.sh --print-token to retrieve its token.", flush=True)
        os.execve(sys.executable, cmd, env)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.CalledProcessError) as exc:
        p.exit(1, "Runner setup failed: " + str(exc) + "\n")


if __name__ == "__main__":
    main()
