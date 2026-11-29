"""Install BlenderGIS (github.com/domlysz/BlenderGIS, GPL) as a Blender add-on.

    blender --background --factory-startup --python install_blendergis.py [-- <source.zip>]

BlenderGIS is not on extensions.blender.org, so this downloads the latest GitHub release source,
copies it to the user add-ons folder as "BlenderGIS", and enables it. Prints BLENDERGIS:<json>.
"""
import json
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile

import addon_utils
import bpy

API = "https://api.github.com/repos/domlysz/BlenderGIS/releases/latest"
UA = {"User-Agent": "local-montage-setup/1.0"}

argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
work = tempfile.mkdtemp(prefix="blendergis_")
try:
    if argv:
        zip_path = argv[0]
        tag = "local"
    else:
        with urllib.request.urlopen(urllib.request.Request(API, headers=UA), timeout=60) as r:
            rel = json.loads(r.read().decode("utf-8"))
        tag = rel["tag_name"]
        zip_path = os.path.join(work, "src.zip")
        with urllib.request.urlopen(urllib.request.Request(rel["zipball_url"], headers=UA), timeout=300) as r, open(zip_path, "wb") as f:
            shutil.copyfileobj(r, f)

    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()
        if any(n.startswith("/") or ".." in n.split("/") for n in names):
            raise SystemExit("refusing to extract: unsafe paths in zip")
        z.extractall(os.path.join(work, "x"))
    root = os.path.join(work, "x", names[0].split("/")[0])
    if not os.path.isfile(os.path.join(root, "__init__.py")):
        raise SystemExit("unexpected archive layout: no __init__.py at the top level")

    addons_dir = bpy.utils.user_resource("SCRIPTS", path="addons", create=True)
    dest = os.path.join(addons_dir, "BlenderGIS")
    if os.path.isdir(dest):
        shutil.rmtree(dest)
    shutil.copytree(root, dest)
    addon_utils.modules_refresh()
    mod = addon_utils.enable("BlenderGIS", default_set=True)
    ops = sorted(o for o in dir(bpy.ops.importgis)) if mod else []
    print("BLENDERGIS:" + json.dumps({"ok": bool(mod), "tag": tag, "path": dest, "importgis_ops": ops}))
finally:
    shutil.rmtree(work, ignore_errors=True)
