"""Real-world terrain, satellite imagery and city buildings for geography / history / climate shots.

    from helpers import terrain
    land = terrain.add_terrain(46.56, 8.0, radius_km=12, size=20, exaggeration=1.6)   # Bernese Alps
    city = terrain.add_buildings(48.8584, 2.2945, radius_m=600, size=20)              # Paris, Eiffel Tower
    terrain.add_terrain(27.99, 86.93, radius_km=20, imagery=False)                       # Everest, height-tinted

Coordinates are latitude, longitude in degrees (copy them from any map: right-click > "What's here").
Everything is centred on that point at the world origin and scaled so the whole area spans `size`
Blender units, so terrain and buildings made with the same centre, radius and size line up.

Data sources (all fetched once, then cached under <project>/assets/terrain/ for offline re-renders):
- Elevation: AWS Terrain Tiles (open data, global, ~30 m detail at best; no key).
- Imagery: EOX "Sentinel-2 cloudless 2016" (CC BY 4.0). Credit it on screen or in the description:
  "Sentinel-2 cloudless - s2maps.eu by EOX IT Services GmbH (contains modified Copernicus
  Sentinel data 2016)".
- Buildings: OpenStreetMap via the Overpass API (ODbL). Credit: "(c) OpenStreetMap contributors".

For GIS files you already have (GeoTIFF DEMs, shapefiles, .osm exports), the BlenderGIS add-on is
installed too: addon_utils.enable("BlenderGIS"); bpy.ops.importgis.georaster(filepath=...),
bpy.ops.importgis.shapefile(filepath=...), bpy.ops.importgis.osm_file(filepath=...).
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import time
import urllib.parse
import urllib.request

import bmesh
import bpy
import numpy as np

UA = {"User-Agent": "local-montage-blender-helper/1.0"}
ELEVATION = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
IMAGERY = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg"
OVERPASS = (  # public Overpass servers, tried in order (they are often busy)
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)
TILE = 256


# ---- caching / downloads -------------------------------------------------------------------------
def _cache(project_dir: str | None, *parts: str) -> str:
    base = project_dir or os.environ.get("MONTAGE_PROJECT_DIR") or os.getcwd()
    d = os.path.join(os.path.abspath(base), "assets", "terrain", *parts)
    os.makedirs(d, exist_ok=True)
    return d


def _fetch(url: str, dest: str, data: bytes | None = None) -> str:
    if os.path.isfile(dest) and os.path.getsize(dest) > 0:
        return dest
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=180) as r:
        body = r.read()
    with open(dest + ".part", "wb") as f:
        f.write(body)
    os.replace(dest + ".part", dest)
    return dest


def _pixels(path: str) -> np.ndarray:
    """RGB(A) pixels of an image file as float array [rows top->bottom, cols, 4]."""
    img = bpy.data.images.load(path, check_existing=False)
    try:
        w, h = img.size
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        return px.reshape(h, w, 4)[::-1]  # Blender stores bottom row first
    finally:
        bpy.data.images.remove(img)


# ---- Web Mercator ----------------------------------------------------------------------------------
def _global_px(lat: float, lon: float, z: int) -> tuple[float, float]:
    n = TILE * 2**z
    x = (lon + 180.0) / 360.0 * n
    s = math.sin(math.radians(lat))
    y = (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n
    return x, y


def _bbox(lat: float, lon: float, radius_m: float):
    dlat = radius_m / 110540.0
    dlon = radius_m / (111320.0 * math.cos(math.radians(lat)))
    return lat - dlat, lat + dlat, lon - dlon, lon + dlon


def _mosaic(url: str, kind: str, lat0, lat1, lon0, lon1, z: int, project_dir) -> tuple[np.ndarray, float, float]:
    """Stitch the tiles covering the bbox. Returns (pixels, global_px_x0, global_px_y0)."""
    x0, y0 = _global_px(lat1, lon0, z)
    x1, y1 = _global_px(lat0, lon1, z)
    tx0, ty0, tx1, ty1 = int(x0 // TILE), int(y0 // TILE), int(x1 // TILE), int(y1 // TILE)
    folder = _cache(project_dir, "tiles", kind, str(z))
    rows = []
    for ty in range(ty0, ty1 + 1):
        row = []
        for tx in range(tx0, tx1 + 1):
            ext = os.path.splitext(url)[1]
            p = _fetch(url.format(z=z, x=tx, y=ty), os.path.join(folder, f"{tx}_{ty}{ext}"))
            row.append(_pixels(p))
        rows.append(np.concatenate(row, axis=1))
    return np.concatenate(rows, axis=0), tx0 * TILE, ty0 * TILE


def _zoom_for(radius_m: float, lat: float, max_tiles_across: int, max_zoom: int) -> int:
    for z in range(max_zoom, 0, -1):
        x0, _ = _global_px(lat, -radius_m / (111320.0 * math.cos(math.radians(lat))), z)
        x1, _ = _global_px(lat, radius_m / (111320.0 * math.cos(math.radians(lat))), z)
        if (x1 - x0) / TILE <= max_tiles_across:
            return z
    return 1


# ---- terrain ---------------------------------------------------------------------------------------
def add_terrain(
    lat: float,
    lon: float,
    radius_km: float = 10.0,
    size: float = 20.0,
    exaggeration: float = 1.5,
    resolution: int = 512,
    imagery: bool = True,
    imagery_detail: int = 8,
    name: str = "Terrain",
    project_dir: str | None = None,
) -> bpy.types.Object:
    """A square of real landscape centred on (lat, lon), `2 * radius_km` across, scaled to `size`
    Blender units wide with heights at the same scale times `exaggeration`. The lowest point sits on
    z=0. imagery=True drapes satellite imagery; False uses a height-tinted (green-brown-white) map.
    resolution: vertices per side (512 is plenty for a hero shot). imagery_detail: max tiles across."""
    radius_m = radius_km * 1000.0
    lat0, lat1, lon0, lon1 = _bbox(lat, lon, radius_m)
    z = _zoom_for(radius_m, lat, 6, 14)
    dem, gx0, gy0 = _mosaic(ELEVATION, "elevation", lat0, lat1, lon0, lon1, z, project_dir)
    rgb = dem[..., :3] * 255.0
    height = rgb[..., 0] * 256.0 + rgb[..., 1] + rgb[..., 2] / 256.0 - 32768.0

    # Sample heights on a regular lat/lon grid
    lats = np.linspace(lat1, lat0, resolution)
    lons = np.linspace(lon0, lon1, resolution)
    gx = np.array([_global_px(lat, lo, z)[0] for lo in lons]) - gx0
    gy = np.array([_global_px(la, lon, z)[1] for la in lats]) - gy0
    xi = np.clip(gx, 0, height.shape[1] - 1.001)
    yi = np.clip(gy, 0, height.shape[0] - 1.001)
    x_i, y_i = xi.astype(int), yi.astype(int)
    fx, fy = xi - x_i, yi - y_i
    h00 = height[np.ix_(y_i, x_i)]
    h01 = height[np.ix_(y_i, x_i + 1)]
    h10 = height[np.ix_(y_i + 1, x_i)]
    h11 = height[np.ix_(y_i + 1, x_i + 1)]
    fxg, fyg = np.meshgrid(fx, fy)
    H = (h00 * (1 - fxg) + h01 * fxg) * (1 - fyg) + (h10 * (1 - fxg) + h11 * fxg) * fyg
    hmin, hmax = float(H.min()), float(H.max())

    scale = size / (2.0 * radius_m)
    xs = np.linspace(-size / 2, size / 2, resolution)
    ys = np.linspace(size / 2, -size / 2, resolution)
    X, Y = np.meshgrid(xs, ys)
    Z = (H - hmin) * scale * exaggeration
    verts = np.stack([X, Y, Z], axis=-1).reshape(-1, 3)
    r = resolution
    idx = np.arange(r * r).reshape(r, r)
    faces = np.stack([idx[:-1, :-1], idx[1:, :-1], idx[1:, 1:], idx[:-1, 1:]], axis=-1).reshape(-1, 4)

    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts.tolist(), [], faces.tolist())
    uv = mesh.uv_layers.new(name="UVMap")
    u = ((X + size / 2) / size).reshape(-1)
    v = ((Y + size / 2) / size).reshape(-1)
    loop_vi = np.empty(len(mesh.loops), dtype=np.int64)
    mesh.loops.foreach_get("vertex_index", loop_vi)
    uv.data.foreach_set("uv", np.stack([u[loop_vi], v[loop_vi]], axis=-1).reshape(-1).astype(np.float32))
    mesh.shade_smooth() if hasattr(mesh, "shade_smooth") else None
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj["elevation_min_m"], obj["elevation_max_m"] = hmin, hmax

    mat = bpy.data.materials.new(f"{name}_mat")
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = 0.9
    if imagery:
        tex_path = _imagery(lat, lon, lat0, lat1, lon0, lon1, radius_m, imagery_detail, project_dir)
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(tex_path, check_existing=True)
        tex.extension = "EXTEND"
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    else:
        geo = nt.nodes.new("ShaderNodeNewGeometry")
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        maprange = nt.nodes.new("ShaderNodeMapRange")
        maprange.inputs["From Max"].default_value = max(float(Z.max()), 1e-6)
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        els = ramp.color_ramp.elements
        els[0].color = (0.10, 0.28, 0.12, 1)
        els[1].position, els[1].color = 1.0, (0.95, 0.95, 0.97, 1)
        for pos, col in ((0.35, (0.45, 0.42, 0.22, 1)), (0.7, (0.42, 0.33, 0.27, 1))):
            e = els.new(pos)
            e.color = col
        nt.links.new(geo.outputs["Position"], sep.inputs["Vector"])
        nt.links.new(sep.outputs["Z"], maprange.inputs["Value"])
        nt.links.new(maprange.outputs["Result"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
    mesh.materials.append(mat)
    return obj


def _imagery(lat, lon, lat0, lat1, lon0, lon1, radius_m, detail, project_dir) -> str:
    key = hashlib.sha1(f"{lat:.5f},{lon:.5f},{radius_m:.0f},{detail}".encode()).hexdigest()[:12]
    out = os.path.join(_cache(project_dir), f"imagery_{key}.png")
    if os.path.isfile(out):
        return out
    z = _zoom_for(radius_m, lat, detail, 13)
    pix, gx0, gy0 = _mosaic(IMAGERY, "imagery", lat0, lat1, lon0, lon1, z, project_dir)
    # Crop the mosaic to the bbox and resample it onto a regular lat/lon grid (matches the mesh UVs)
    n = 2048
    lats = np.linspace(lat1, lat0, n)
    lons = np.linspace(lon0, lon1, n)
    gx = np.clip(np.array([_global_px(lat, lo, z)[0] for lo in lons]) - gx0, 0, pix.shape[1] - 1).astype(int)
    gy = np.clip(np.array([_global_px(la, lon, z)[1] for la in lats]) - gy0, 0, pix.shape[0] - 1).astype(int)
    crop = pix[np.ix_(gy, gx)]
    img = bpy.data.images.new("terrain_imagery", n, n, alpha=False)
    img.pixels.foreach_set(np.ascontiguousarray(crop[::-1]).reshape(-1).astype(np.float32))
    img.filepath_raw = out
    img.file_format = "PNG"
    img.save()
    bpy.data.images.remove(img)
    return out


# ---- buildings -------------------------------------------------------------------------------------
def add_buildings(
    lat: float,
    lon: float,
    radius_m: float = 500.0,
    size: float = 20.0,
    exaggeration: float = 1.0,
    default_height_m: float = 10.0,
    name: str = "Buildings",
    project_dir: str | None = None,
) -> bpy.types.Object:
    """OpenStreetMap building footprints within `radius_m` of (lat, lon), extruded to their mapped
    height (or levels x 3 m, else default_height_m), as one mesh scaled like add_terrain(size=...)
    over a `radius_m` area. Assign any material; the heights are stored per face in "height_m"."""
    lat0, lat1, lon0, lon1 = _bbox(lat, lon, radius_m)
    q = f'[out:json][timeout:120];(way["building"]({lat0},{lon0},{lat1},{lon1}););out geom;'
    key = hashlib.sha1(q.encode()).hexdigest()[:12]
    dest = os.path.join(_cache(project_dir), f"osm_{key}.json")
    body = urllib.parse.urlencode({"data": q}).encode()
    errors = []
    for attempt in range(2):
        for server in OVERPASS:
            try:
                path = _fetch(server, dest, data=body)
                break
            except Exception as e:  # busy / rate-limited server: try the next one
                errors.append(f"{server}: {e}")
        else:
            time.sleep(5 * (attempt + 1))
            continue
        break
    else:
        raise RuntimeError("OpenStreetMap download failed on every server:\n  " + "\n  ".join(errors))
    with open(path, encoding="utf-8") as f:
        ways = json.load(f).get("elements", [])

    scale = size / (2.0 * radius_m)
    kx = 111320.0 * math.cos(math.radians(lat)) * scale
    ky = 110540.0 * scale
    bm = bmesh.new()
    hl = bm.faces.layers.float.new("height_m")
    for w in ways:
        geom = w.get("geometry") or []
        if len(geom) < 4:
            continue
        tags = w.get("tags", {})
        try:
            h = float(str(tags.get("height", "")).split()[0])
        except (ValueError, IndexError):
            try:
                h = float(tags.get("building:levels")) * 3.0
            except (TypeError, ValueError):
                h = default_height_m
        pts = [((p["lon"] - lon) * kx, (p["lat"] - lat) * ky) for p in geom[:-1]]
        if max(abs(x) for x, _ in pts) > size / 2 or max(abs(y) for _, y in pts) > size / 2:
            continue
        try:
            verts = [bm.verts.new((x, y, 0.0)) for x, y in pts]
            face = bm.faces.new(verts)
        except ValueError:
            continue
        if face.normal.z < 0:
            face.normal_flip()
        res = bmesh.ops.extrude_face_region(bm, geom=[face])
        top = [e for e in res["geom"] if isinstance(e, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, verts=top, vec=(0, 0, h * scale * exaggeration))
        for f in {f for v in top for f in v.link_faces}:
            f[hl] = h
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj["building_count"] = len(ways)
    return obj
