"""Real-world terrain, satellite imagery and city buildings for geography / history / climate shots.

    from helpers import terrain
    land = terrain.add_terrain(46.56, 8.0, radius_km=12, size=20, exaggeration=1.6)   # Bernese Alps
    city = terrain.add_buildings(48.8584, 2.2945, radius_m=600, size=20)              # Paris on flat ground
    town = terrain.add_buildings(46.62, 8.04, radius_m=700, terrain=land)              # Grindelwald, on the slope
    terrain.add_terrain(27.99, 86.93, radius_km=20, imagery=False)                       # Everest, height-tinted

Coordinates are latitude, longitude in degrees (copy them from any map: right-click > "What's here").
Everything is centred on that point at the world origin and scaled so the whole area spans `size`
Blender units. To put buildings on a landscape, pass the terrain object: add_buildings(...,
terrain=land) reuses its position and scale and sets each building on the ground.

Data sources (fetched once into the shared download cache, <repo>/.cache/downloads/terrain/, outside
any project's Git; each project's assets/downloads.json lists what it used, with the credit lines,
and downloads.credits() returns them for an end card):
- Elevation: AWS Terrain Tiles (open data, global, ~30 m detail at best; no key). Credit:
  "Terrain Tiles (Mapzen / AWS Open Data: SRTM, GMTED2010, ETOPO1 and other sources)".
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

import bmesh
import bpy
import numpy as np

from . import downloads

ELEVATION = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
IMAGERY = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg"
OVERPASS = (  # public Overpass servers, tried in order (they are often busy)
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)
TILE = 256


# ---- credits ----------------------------------------------------------------------------------
CREDIT_ELEVATION = "Terrain Tiles (Mapzen / AWS Open Data: SRTM, GMTED2010, ETOPO1 and other sources)"
CREDIT_IMAGERY = ("Sentinel-2 cloudless - s2maps.eu by EOX IT Services GmbH "
                  "(contains modified Copernicus Sentinel data 2016)")
CREDIT_OSM = "(c) OpenStreetMap contributors"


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


def _mosaic(url: str, kind: str, lat0, lat1, lon0, lon1, z: int, project_dir, track: bool = False,
            credit: str = "", license: str = "") -> tuple[np.ndarray, float, float]:
    """Stitch the tiles covering the bbox. Returns (pixels, global_px_x0, global_px_y0)."""
    x0, y0 = _global_px(lat1, lon0, z)
    x1, y1 = _global_px(lat0, lon1, z)
    tx0, ty0, tx1, ty1 = int(x0 // TILE), int(y0 // TILE), int(x1 // TILE), int(y1 // TILE)
    rows = []
    for ty in range(ty0, ty1 + 1):
        row = []
        for tx in range(tx0, tx1 + 1):
            ext = os.path.splitext(url)[1]
            p = downloads.fetch(url.format(z=z, x=tx, y=ty), f"terrain/tiles/{kind}/{z}/{tx}_{ty}{ext}",
                                track=track, source=kind, license=license, credit=credit,
                                timeout=180, project_dir=project_dir)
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
    dem, gx0, gy0 = _mosaic(ELEVATION, "elevation", lat0, lat1, lon0, lon1, z, project_dir, track=True,
                            credit=CREDIT_ELEVATION, license="open data (see registry.opendata.aws/terrain-tiles)")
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
    # Georeference, so add_buildings(terrain=obj) can use the same mapping and sit on the ground
    obj["geo_lat"], obj["geo_lon"] = float(lat), float(lon)
    obj["units_per_metre"] = float(scale)
    obj["half_size"] = float(size) / 2.0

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
    rel = f"terrain/imagery_{key}.png"
    out = os.path.join(downloads.cache_dir("terrain"), f"imagery_{key}.png")

    def note() -> str:
        downloads.record(rel, IMAGERY, source="EOX Sentinel-2 cloudless 2016", license="CC BY 4.0",
                         credit=CREDIT_IMAGERY, project_dir=project_dir)
        return out

    if os.path.isfile(out):
        return note()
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
    return note()


# ---- buildings -------------------------------------------------------------------------------------
def _overpass(query: str, project_dir) -> list[dict]:
    key = hashlib.sha1(query.encode()).hexdigest()[:12]
    body = urllib.parse.urlencode({"data": query}).encode()
    errors = []
    for attempt in range(2):
        for server in OVERPASS:
            try:
                path = downloads.fetch(server, f"terrain/osm_{key}.json", data=body, timeout=180,
                                       source="OpenStreetMap (Overpass API)", license="ODbL",
                                       credit=CREDIT_OSM, project_dir=project_dir)
                with open(path, encoding="utf-8") as f:
                    return json.load(f).get("elements", [])
            except Exception as e:  # busy / rate-limited server: try the next one
                errors.append(f"{server}: {e}")
        time.sleep(5 * (attempt + 1))
    raise RuntimeError("OpenStreetMap download failed on every server:\n  " + "\n  ".join(errors))


def _height_m(tags: dict, default_height_m: float) -> float:
    try:
        return float(str(tags.get("height", "")).replace("m", " ").split()[0])
    except (ValueError, IndexError):
        try:
            return float(tags.get("building:levels")) * 3.0
        except (TypeError, ValueError):
            return default_height_m


def _outer_rings(element: dict) -> list[list[dict]]:
    """Closed outer rings of a building way, or of a building multipolygon relation."""
    if element.get("type") == "way":
        rings = [element.get("geometry") or []]
    else:
        rings = [m.get("geometry") or [] for m in element.get("members", []) if m.get("role") == "outer"]
    return [r for r in rings if len(r) >= 4 and r[0]["lat"] == r[-1]["lat"] and r[0]["lon"] == r[-1]["lon"]]


def add_buildings(
    lat: float,
    lon: float,
    radius_m: float = 500.0,
    size: float = 20.0,
    exaggeration: float = 1.0,
    default_height_m: float = 10.0,
    terrain: bpy.types.Object | None = None,
    name: str = "Buildings",
    project_dir: str | None = None,
) -> bpy.types.Object:
    """OpenStreetMap buildings within `radius_m` of (lat, lon), extruded to their mapped height (or
    levels x 3 m, else default_height_m). Includes multipolygon buildings (courtyard blocks, large
    landmarks). Heights are stored per face in the "height_m" attribute.

    Without `terrain`: centred on (lat, lon) on flat ground at z=0, spanning `size` units.
    With `terrain=<object from add_terrain>`: uses that terrain's position and scale (so a 500 m city
    patch lands in the right spot on a 20 km landscape, and `size` is ignored), sets each building
    on the ground surface, and follows the terrain object if you move it."""
    lat0, lat1, lon0, lon1 = _bbox(lat, lon, radius_m)
    bb = f"({lat0},{lon0},{lat1},{lon1})"
    elements = _overpass(f'[out:json][timeout:120];(way["building"]{bb};relation["building"]["type"="multipolygon"]{bb};);out geom;', project_dir)

    if terrain is not None:
        if "units_per_metre" not in terrain:
            raise ValueError("terrain must be an object made by terrain.add_terrain()")
        clat, clon = float(terrain["geo_lat"]), float(terrain["geo_lon"])
        scale, half = float(terrain["units_per_metre"]), float(terrain["half_size"])
        from mathutils import Vector
        from mathutils.bvhtree import BVHTree

        depsgraph = bpy.context.evaluated_depsgraph_get()
        evaluated = terrain.evaluated_get(depsgraph)
        tm = evaluated.to_mesh()
        bvh = BVHTree.FromPolygons([v.co.copy() for v in tm.vertices], [tuple(p.vertices) for p in tm.polygons])
        ceiling = max(v.co.z for v in tm.vertices) + 1000.0
        evaluated.to_mesh_clear()

        def ground(x: float, y: float) -> float | None:
            hit = bvh.ray_cast(Vector((x, y, ceiling)), Vector((0.0, 0.0, -1.0)))
            return hit[0].z if hit[0] is not None else None
    else:
        clat, clon, scale, half = lat, lon, size / (2.0 * radius_m), size / 2.0

        def ground(x: float, y: float) -> float | None:
            return 0.0

    kx = 111320.0 * math.cos(math.radians(clat)) * scale
    ky = 110540.0 * scale
    bm = bmesh.new()
    hl = bm.faces.layers.float.new("height_m")
    count = 0
    for el in elements:
        h = _height_m(el.get("tags", {}), default_height_m)
        for ring in _outer_rings(el):
            pts = [((p["lon"] - clon) * kx, (p["lat"] - clat) * ky) for p in ring[:-1]]
            if max(abs(x) for x, _ in pts) > half or max(abs(y) for _, y in pts) > half:
                continue
            zs = [ground(x, y) for x, y in pts]
            if any(z is None for z in zs):
                continue
            base, rise = min(zs), max(zs) - min(zs)  # sink into slopes rather than float above them
            try:
                verts = [bm.verts.new((x, y, base)) for x, y in pts]
                face = bm.faces.new(verts)
            except ValueError:
                continue
            if face.normal.z < 0:
                face.normal_flip()
            res = bmesh.ops.extrude_face_region(bm, geom=[face])
            top = [e for e in res["geom"] if isinstance(e, bmesh.types.BMVert)]
            bmesh.ops.translate(bm, verts=top, vec=(0, 0, rise + h * scale * exaggeration))
            for f in {f for v in top for f in v.link_faces}:
                f[hl] = h
            count += 1
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    if terrain is not None:
        obj.parent = terrain  # local coordinates match the terrain's, so it follows any move
    obj["building_count"] = count
    return obj
