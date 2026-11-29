"""Real molecules from scientific databases, via the Molecular Nodes extension.

    from helpers import molecules
    hb = molecules.load("4HHB", style="cartoon", size=3.0, location=(0, 0, 1))   # hemoglobin
    dna = molecules.load("1BNA", style="ball_and_stick", color="#46e6ff")
    hb.object.rotation_euler.z = 0.6      # .object is the Blender object; animate it like any other

`code` is a Protein Data Bank ID (https://www.rcsb.org). Proteins look best as "cartoon" or
"surface"; small molecules and DNA as "ball_and_stick" or "sticks"; "spheres" shows every atom.
`selection` limits a style to part of the structure using an MDAnalysis selection string, e.g.
"protein", "nucleic", "resname HEM" (the haem groups), "chainID A".

Structures download once into the shared download cache (<repo>/.cache/downloads/molecules/,
outside any project's Git); the project's assets/downloads.json records each one with its credit line.
Needs the Molecular Nodes extension (npm run doctor -- --fix installs it).
"""
from __future__ import annotations

import os

import addon_utils
import bpy
import numpy as np
from mathutils import Matrix, Vector

from . import downloads

MODULE = "bl_ext.blender_org.molecularnodes"


def _mn():
    if not any(m.__name__ == MODULE for m in addon_utils.modules()):
        raise RuntimeError("Molecular Nodes is not installed. Run: npm run doctor -- --fix")
    if not addon_utils.check(MODULE)[1]:
        addon_utils.enable(MODULE, default_set=True)
    import importlib

    return importlib.import_module(MODULE)


def _cache() -> str:
    return downloads.cache_dir("molecules")


def _place(mol, size: float | None, location) -> None:
    """Centre the molecule on `location` and scale it so its largest extent is `size` units.

    The atoms are shifted so the object's origin is the molecule's centre: rotating or scaling
    `.object` then spins it in place instead of swinging it around the file's coordinate origin."""
    ob = mol.object
    n = len(ob.data.vertices)
    pts = np.empty(n * 3, dtype=np.float64)
    if n:
        ob.data.vertices.foreach_get("co", pts)
    pts = pts.reshape(-1, 3) if n else np.zeros((1, 3))
    lo, hi = pts.min(axis=0), pts.max(axis=0)
    centre = (lo + hi) / 2.0
    extent = float(max(hi - lo)) or 1.0
    if n:
        ob.data.transform(Matrix.Translation(Vector((-centre).tolist())))
        ob.data.update()
    s = (size / extent) if size else 1.0
    ob.scale = (s, s, s)
    ob.location = tuple(float(v) for v in location)


def load(
    code: str,
    style: str = "cartoon",
    selection: str | None = None,
    color: str | tuple | None = None,
    size: float | None = 3.0,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    database: str = "rcsb",
    project_dir: str | None = None,
):
    """Download (once) and add a structure. Returns the Molecular Nodes Molecule; its Blender
    object is `.object`. Add more looks with `.add_style(style, selection=..., color=...)`."""
    mn = _mn()
    mol = mn.Molecule.fetch(code, cache=_cache(), database=database)
    for name in os.listdir(_cache()):
        if os.path.splitext(name)[0].lower() == code.lower():
            downloads.record(f"molecules/{name}", f"{database}:{code}", source="Protein Data Bank", license="CC0",
                             credit=f"Molecular structure: RCSB Protein Data Bank (PDB ID {code.upper()})",
                             project_dir=project_dir)
    mol.add_style(style, selection=selection, color=color)
    _place(mol, size, location)
    return mol


def load_file(
    path: str,
    style: str = "ball_and_stick",
    selection: str | None = None,
    color: str | tuple | None = None,
    size: float | None = 3.0,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
):
    """Add a structure from a local .pdb / .cif / .bcif / .mol / .sdf file."""
    mn = _mn()
    mol = mn.Molecule.load(path)
    mol.add_style(style, selection=selection, color=color)
    _place(mol, size, location)
    return mol
