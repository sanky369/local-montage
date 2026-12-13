"""Shot-local word cues, camera composition and preview auditions."""
import re
import bpy
from mathutils import Vector


class Clock:
    """Seconds are relative to the original narration. Blender frames start at one."""
    def __init__(self, words, fps=24, origin=0.0):
        if fps <= 0:
            raise ValueError("Expected a positive frame rate")
        self.words, self.fps, self.origin = words, fps, origin

    def frame(self, seconds):
        return 1 + round((seconds - self.origin) * self.fps)

    def cue(self, phrase, occurrence=1, offset=0, edge="start"):
        tokens = lambda s: re.sub(r"[^\w]+", "", s.casefold())
        wanted = [tokens(w) for w in phrase.split()]
        actual = [tokens(w["word"]) for w in self.words]
        if wanted and edge in ("start", "end"):
            for i in range(len(actual) - len(wanted) + 1):
                if actual[i:i+len(wanted)] == wanted:
                    occurrence -= 1
                    if occurrence == 0:
                        j = i if edge == "start" else i + len(wanted) - 1
                        return self.frame(self.words[j][edge] + offset)
        raise ValueError(f"Unmatched narration cue: {phrase}")

    def beats(self, **events):
        return {name: self.cue(*spec) if isinstance(spec, tuple) else self.cue(spec)
                for name, spec in events.items()}


def frame_subjects(camera, subjects, direction=(0, -1, .25), margin=.1):
    """Fit evaluated bounds in an unconstrained camera. Direction points toward the camera."""
    if not 0 <= margin < .5 or not Vector(direction).length or camera.parent or camera.constraints:
        raise ValueError("Use a free camera, nonzero direction and margin in [0, .5)")
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    points = [obj.matrix_world @ Vector(c) for src in subjects
              for obj in [src.evaluated_get(graph)] for c in obj.bound_box]
    if not points:
        raise ValueError("No subjects")
    center = sum(points, Vector()) / len(points)
    direction = Vector(direction).normalized()
    camera.rotation_euler = (-direction).to_track_quat('-Z', 'Y').to_euler()
    camera.location = center + direction * 10
    bpy.context.view_layer.update()
    coords = [v for p in points for v in center + (p-center) / (1-2*margin)]
    location, scale = camera.camera_fit_coords(graph, coords)
    camera.location = location
    if camera.data.type == "ORTHO":
        camera.data.ortho_scale = scale
    camera.data.dof.focus_distance = (location-center).length
    bpy.context.view_layer.update()
    return camera


def audition(camera, subjects, output, angles=((0,-1,.15), (1,-1,.5), (-1,-1,.35))):
    """Render a contact sheet in Blender and restore the active scene."""
    scene = bpy.context.scene
    r = scene.render
    old = scene.camera, r.resolution_percentage, r.filepath, r.image_settings.file_format
    temp = camera.copy()
    temp.data = camera.data.copy()
    scene.collection.objects.link(temp)
    scene.camera = temp
    r.resolution_percentage = max(1, min(100, int(38400/max(r.resolution_x, r.resolution_y))))
    r.image_settings.file_format = 'PNG'
    import tempfile
    from pathlib import Path
    import numpy as np
    tiles = []
    try:
        with tempfile.TemporaryDirectory(dir=Path(output).parent) as d:
            for i, angle in enumerate(angles):
                frame_subjects(temp, subjects, angle)
                r.filepath = str(Path(d) / f"{i}.png")
                bpy.ops.render.render(write_still=True)
                img = bpy.data.images.load(r.filepath)
                w, h = img.size
                tile = np.empty(w*h*4, dtype=np.float32)
                img.pixels.foreach_get(tile)
                tiles.append(tile.reshape(h,w,4))
                bpy.data.images.remove(img)
        sheet = bpy.data.images.new("Audition", width=w*len(tiles), height=h)
        sheet.pixels.foreach_set(np.concatenate(tiles, axis=1).ravel())
        sheet.filepath_raw = str(output)
        sheet.file_format = 'PNG'
        sheet.save()
        bpy.data.images.remove(sheet)
    finally:
        scene.camera, r.resolution_percentage, r.filepath, r.image_settings.file_format = old
        data = temp.data
        bpy.data.objects.remove(temp, do_unlink=True)
        bpy.data.cameras.remove(data)
