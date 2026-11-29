"""Shared cache for third-party downloads (Poly Haven, terrain tiles, OpenStreetMap, PDB structures).

Big binary downloads used to land in each project's assets/ folder and were committed into the
project's Git history on every cut (hundreds of MB for a few HDRIs and map tiles), and copied into
every delivery worktree. They now live once, outside any project, in

    <repo>/.cache/downloads/            (override with MONTAGE_DOWNLOAD_CACHE in .env)

and are shared by every project. Each project keeps only a small, Git-tracked manifest,
assets/downloads.json, listing what it used: source URL, SHA-256, size, licence and credit line.
The manifest doubles as the film's credits list (see credits()).

If the cache is cleared, files download again on the next render, and a SHA-256 that differs from
the manifest is reported, because upstream data (OpenStreetMap especially) changes over time.
"""
from __future__ import annotations

import hashlib
import json
import os
import urllib.request

UA = {"User-Agent": "local-montage-blender-helper/1.0"}
_REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


def cache_root() -> str:
    root = os.environ.get("MONTAGE_DOWNLOAD_CACHE") or os.path.join(_REPO, ".cache", "downloads")
    os.makedirs(root, exist_ok=True)
    return root


def cache_dir(*parts: str) -> str:
    d = os.path.join(cache_root(), *parts)
    os.makedirs(d, exist_ok=True)
    return d


def _project_dir(project_dir: str | None) -> str | None:
    d = project_dir or os.environ.get("MONTAGE_PROJECT_DIR") or os.getcwd()
    d = os.path.abspath(d)
    # Only record into real projects (they have a timeline.json); never into arbitrary folders
    return d if os.path.isfile(os.path.join(d, "timeline.json")) else None


def _sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _manifest_path(project_dir: str) -> str:
    return os.path.join(project_dir, "assets", "downloads.json")


def _load_manifest(project_dir: str) -> dict:
    p = _manifest_path(project_dir)
    if os.path.isfile(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return {"cache": "<repo>/.cache/downloads (MONTAGE_DOWNLOAD_CACHE)", "files": {}}


def record(
    rel: str,
    url: str,
    *,
    source: str = "",
    license: str = "",
    credit: str = "",
    project_dir: str | None = None,
) -> None:
    """Note in the project's manifest that it uses cache file `rel` (path relative to the cache)."""
    proj = _project_dir(project_dir)
    if proj is None:
        return
    abs_path = os.path.join(cache_root(), rel)
    if not os.path.isfile(abs_path):
        return
    digest = _sha256(abs_path)
    manifest = _load_manifest(proj)
    files = manifest.setdefault("files", {})
    key = rel.replace("\\", "/")
    old = files.get(key)
    if old and old.get("sha256") and old["sha256"] != digest:
        print(f"[downloads] {key} differs from the copy this project used before (upstream data changed)")
    entry = {"url": url, "sha256": digest, "bytes": os.path.getsize(abs_path), "source": source, "license": license}
    if credit:
        entry["credit"] = credit
    if old == entry:
        return
    files[key] = entry
    os.makedirs(os.path.dirname(_manifest_path(proj)), exist_ok=True)
    tmp = _manifest_path(proj) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({**manifest, "files": dict(sorted(files.items()))}, f, indent=2)
        f.write("\n")
    os.replace(tmp, _manifest_path(proj))


def fetch(
    url: str,
    rel: str,
    *,
    data: bytes | None = None,
    source: str = "",
    license: str = "",
    credit: str = "",
    timeout: int = 300,
    project_dir: str | None = None,
    track: bool = True,
) -> str:
    """Download `url` (POST `data` if given) into the shared cache at `rel`, unless it is already
    there, and record it in the project's manifest. Returns the absolute path.
    track=False skips the manifest (for intermediate files such as raw map tiles)."""
    dest = os.path.join(cache_root(), rel)
    if not (os.path.isfile(dest) and os.path.getsize(dest) > 0):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        req = urllib.request.Request(url, data=data, headers=UA)
        tmp = f"{dest}.{os.getpid()}.part"
        with urllib.request.urlopen(req, timeout=timeout) as r, open(tmp, "wb") as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        os.replace(tmp, dest)
    if track:
        record(rel, url, source=source, license=license, credit=credit, project_dir=project_dir)
    return dest


def credits(project_dir: str | None = None) -> list[str]:
    """Distinct credit lines this project's downloads require (for an end card or description)."""
    proj = _project_dir(project_dir)
    if proj is None:
        return []
    seen: list[str] = []
    for entry in _load_manifest(proj).get("files", {}).values():
        c = entry.get("credit")
        if c and c not in seen:
            seen.append(c)
    return seen
