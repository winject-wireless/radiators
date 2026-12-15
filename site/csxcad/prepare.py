#!/usr/bin/env python3
"""Assemble the CSXCAD editor as a self-contained static web app.

* Downloads the pinned three.js modules into site/csxcad/vendor/ (cached).
* Copies explicitly maintained examples into site/csxcad/examples/ with
  an index.json, so "Open example" works offline.
* Writes a complete copy to --out (default: site/csxcad/www, the Capacitor
  webDir) with the service-worker cache version stamped.

No runtime CDN: the published page and the Android APK load only local files.
"""
import argparse
import hashlib
import os
import re
import json
from pathlib import Path
from shutil import copy2, copytree, rmtree
from urllib.request import Request, urlopen

THREE_VERSION = "0.160.0"
VENDOR = {
    "three.module.min.js": (f"build/three.module.min.js", b"REVISION", 500_000),
    "addons/controls/OrbitControls.js": (f"examples/jsm/controls/OrbitControls.js", b"class OrbitControls", 10_000),
    "addons/environments/RoomEnvironment.js": (f"examples/jsm/environments/RoomEnvironment.js", b"class RoomEnvironment", 1_000),
    "addons/controls/TransformControls.js": (f"examples/jsm/controls/TransformControls.js", b"class TransformControls", 10_000),
}
# CodeMirror 5: classic scripts (no bundler), loaded on demand by js/code-editor.js.
CM_VERSION = "5.65.16"
CM_FILES = {
    "lib/codemirror.js": (b"CodeMirror", 300_000),
    "lib/codemirror.css": (b".CodeMirror", 5_000),
    "mode/javascript/javascript.js": (b"defineMode", 20_000),
    "addon/hint/show-hint.js": (b"showHint", 10_000),
    "addon/hint/show-hint.css": (b"CodeMirror-hints", 300),
    "addon/edit/closebrackets.js": (b"autoCloseBrackets", 3_000),
    "addon/edit/matchbrackets.js": (b"matchBrackets", 3_000),
    "addon/comment/comment.js": (b"toggleComment", 3_000),
    "addon/selection/active-line.js": (b"styleActiveLine", 1_000),
}
CM_CDNS = (
    "https://cdn.jsdelivr.net/npm/codemirror@{v}/{path}",
    "https://unpkg.com/codemirror@{v}/{path}",
)
CDNS = (
    "https://cdn.jsdelivr.net/npm/three@{v}/{path}",
    "https://unpkg.com/three@{v}/{path}",
)
APP_FILES = ("index.html", "help.html", "app.css", "manifest.webmanifest", "icon.png", "app-icon-192.png", "app-icon-512.png", "wordmark.png", "sw.js")

here = Path(__file__).resolve().parent
repo = here.parent.parent


def fetch_vendor():
    vendor = here / "vendor"
    stamp = vendor / "VERSION"
    if stamp.is_file() and stamp.read_text().strip() == THREE_VERSION and all(
            (vendor / name).is_file() for name in VENDOR):
        return
    for name, (path, marker, min_size) in VENDOR.items():
        errors = []
        for pattern in CDNS:
            url = pattern.format(v=THREE_VERSION, path=path)
            try:
                with urlopen(Request(url, headers={"User-Agent": "radiators-csxcad-prepare/1.0"}), timeout=35) as r:
                    body = r.read()
                if len(body) < min_size or marker not in body:
                    raise ValueError(f"unexpected content ({len(body)} bytes)")
                target = vendor / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(body)
                print(f"vendored three@{THREE_VERSION} {name} from {url} ({len(body)} bytes)")
                break
            except Exception as error:  # try the next CDN
                errors.append(f"{url}: {error}")
        else:
            raise RuntimeError("Failed to vendor three.js:\n" + "\n".join(errors))
    stamp.write_text(THREE_VERSION + "\n")


def fetch_codemirror():
    vendor = here / "vendor" / "codemirror"
    stamp = vendor / "VERSION"
    if stamp.is_file() and stamp.read_text().strip() == CM_VERSION and all(
            (vendor / name).is_file() for name in CM_FILES):
        return
    for name, (marker, min_size) in CM_FILES.items():
        errors = []
        for pattern in CM_CDNS:
            url = pattern.format(v=CM_VERSION, path=name)
            try:
                with urlopen(Request(url, headers={"User-Agent": "radiators-csxcad-prepare/1.0"}), timeout=35) as r:
                    body = r.read()
                if len(body) < min_size or marker not in body:
                    raise ValueError(f"unexpected content ({len(body)} bytes)")
                target = vendor / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(body)
                print(f"vendored codemirror@{CM_VERSION} {name} ({len(body)} bytes)")
                break
            except Exception as error:
                errors.append(f"{url}: {error}")
        else:
            raise RuntimeError("Failed to vendor CodeMirror:\n" + "\n".join(errors))
    stamp.write_text(CM_VERSION + "\n")


# Pinned CAD-only solid Boolean kernel. Keep it separate from openEMS and
# distribute the JS, WASM and upstream license locally (no runtime CDN).
MANIFOLD_VERSION = "3.1.1"
MANIFOLD_FILES = {
    "manifold.js": (b"WebAssembly", 50_000),
    "manifold.wasm": (b"\x00asm", 100_000),
    "LICENSE": (b"Apache License", 5_000),
}


def fetch_manifold():
    vendor = here / "vendor" / "manifold"
    stamp = vendor / "VERSION"
    if stamp.is_file() and stamp.read_text().strip() == MANIFOLD_VERSION and all(
            (vendor / name).is_file() for name in MANIFOLD_FILES):
        return
    vendor.mkdir(parents=True, exist_ok=True)
    for name, (marker, min_size) in MANIFOLD_FILES.items():
        errors = []
        for base in ("https://cdn.jsdelivr.net/npm", "https://unpkg.com"):
            url = f"{base}/manifold-3d@{MANIFOLD_VERSION}/{name}"
            try:
                with urlopen(Request(url, headers={"User-Agent": "radiators-csxcad-prepare/1.0"}), timeout=35) as response:
                    body = response.read()
                if len(body) < min_size or marker not in body:
                    raise ValueError(f"unexpected content ({len(body)} bytes)")
                (vendor / name).write_bytes(body)
                break
            except Exception as error:
                errors.append(f"{url}: {error}")
        else:
            raise RuntimeError("Failed to vendor Manifold:\n" + "\n".join(errors))
    stamp.write_text(MANIFOLD_VERSION + "\n")


# openEMS compiled to WebAssembly (site/openems, built by wasm/openems): copied into the
# editor so it is self-contained (Pages, PWA and the Android wrapper).
OPENEMS_FILES = ("openems.js", "openems-core.js", "openems-post.js", "openems-worker.js", "webgpu-worker.js",
                 "openems.mjs", "openems.wasm", "BUILD-INFO.txt")


def copy_openems():
    src, dst = repo / "site" / "openems", here / "vendor" / "openems"
    dst.mkdir(parents=True, exist_ok=True)
    for name in OPENEMS_FILES:
        if not (src / name).is_file():
            raise RuntimeError(f"missing {src / name} (openEMS wasm build)")
        copy2(src / name, dst / name)


def collect_examples():
    target = here / "examples"
    if target.exists():
        rmtree(target)
    target.mkdir()
    index = []
    # Only deliberately added examples are published; research designs and test fixtures are not.
    for source in sorted((repo / "examples").glob("*.json")):
        cfg = json.loads(source.read_text())
        if cfg.get("schema_version") != 2:
            raise ValueError(f"Bundled example must use schema v2: {source}")
        name = "examples__" + source.name
        copy2(source, target / name)
        result_source = source.parent / "results" / (source.stem + ".result.json")
        result_fields = {}
        if result_source.is_file():
            result = json.loads(result_source.read_text())
            if result.get("schema_version") != 2 or not result.get("input_config") or not result.get("s11"):
                raise ValueError(f"Invalid bundled simulation result: {result_source}")
            result_name = "examples__" + result_source.name
            result.setdefault("editor_template_config", cfg)
            result.setdefault("editor_case_index", 0)
            (target / result_name).write_text(json.dumps(result, separators=(",", ":")))
            result_fields["result"] = result_name
        index.append({
            **result_fields,
            "file": name, "source": "examples/" + source.name, "name": cfg["name"],
            "description": cfg.get("description", "")[:160],
            "sweep": "sweep" in cfg, "generator": "generator" in cfg,
        })
    (target / "index.json").write_text(json.dumps(index, indent=1))
    print(f"bundled {len(index)} schema v2 example(s)")


def verify_shell(out: Path):
    """The service worker's shell must list every file it needs, and no others.

    sw.js adds the shell entries individually, so a missing file no longer
    fails the install; without this check it would instead disappear silently
    and only break offline use (and in-browser simulation) later. The shell is
    served cache-first, so a module imported by a shell module but left off the
    list is worse than absent: offline it cannot be resolved at all, and online
    it is fetched network-first, which lets one build import another build's
    code.
    """
    text = (out / "sw.js").read_text()
    body = text.split("const SHELL = [", 1)[1].split("];", 1)[0]
    body = re.sub(r"//[^\n]*", "", body)  # the list may carry // comments
    paths = [entry.strip().strip('",\'') for entry in body.replace("\n", " ").split(",")]
    paths = [p for p in paths if p]
    missing = sorted({p for p in paths if p not in ("./",) and not (out / p[2:]).is_file()})
    if missing:
        raise RuntimeError("service worker shell lists missing file(s): " + ", ".join(missing))

    listed = {p[2:] for p in paths if p.startswith("./")}
    unlisted = set()
    for entry in sorted(listed):
        if not entry.endswith(".js"):
            continue
        source = out / entry
        for spec in re.findall(r"""^\s*(?:import|export)[^'"\n]*?from\s*['"]([^'"]+)['"]""",
                               source.read_text(), re.MULTILINE):
            if not spec.startswith("."):
                continue  # bare specifier: not ours to precache
            target = os.path.normpath(os.path.join(os.path.dirname(entry), spec))
            if target not in listed and (out / target).is_file():
                unlisted.add(f"{target} (imported by {entry})")
    if unlisted:
        raise RuntimeError("service worker shell is missing module(s) its own modules import: "
                           + ", ".join(sorted(unlisted)))
    print(f"service worker shell: {len(paths)} path(s) present, imports all listed")


def build(out: Path):
    if out.exists():
        rmtree(out)
    out.mkdir(parents=True)
    for name in APP_FILES:
        copy2(here / name, out / name)
    for folder in ("js", "vendor", "examples"):
        copytree(here / folder, out / folder)
    verify_shell(out)
    digest = hashlib.sha256()
    for path in sorted(p for p in out.rglob("*") if p.is_file()):
        digest.update(path.relative_to(out).as_posix().encode())
        digest.update(path.read_bytes())
    version = digest.hexdigest()[:12]
    sw = out / "sw.js"
    sw.write_text(sw.read_text().replace("CACHE_VERSION", version))
    html = out / "index.html"
    html.write_text(html.read_text().replace("EDITOR_BUILD", version))
    print(f"CSXCAD editor assembled in {out} (cache {version})")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=here / "www",
                        help="output directory (default: site/csxcad/www for Capacitor)")
    args = parser.parse_args()
    fetch_vendor()
    fetch_codemirror()
    fetch_manifold()
    copy_openems()
    collect_examples()
    build(args.out.resolve())


if __name__ == "__main__":
    main()
