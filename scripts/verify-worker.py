"""Check helper reachability and partial frame recovery without starting Blender."""
import struct
import sys
import tempfile
import zlib
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages" / "blender-worker"))
from checkpoints import discard_partial

with patch.dict(sys.modules, {name: MagicMock() for name in ("bpy", "gpu_setup", "introspect")}):
    from worker import _helper_dependencies


# Load the one module: the helpers package itself needs a running Blender.
with patch.dict(sys.modules, {"mathutils": MagicMock()}):
    staging = spec_from_file_location("staging", Path(sys.path[0]) / "helpers" / "staging.py")
    visemes = module_from_spec(staging)
    staging.loader.exec_module(visemes)
    visemes = visemes.visemes


class Key:
    """Stands in for one shape key and remembers its keyframes."""
    def __init__(self):
        self.value, self.frames = 0, {}

    def keyframe_insert(self, _, frame):
        self.frames[frame] = self.value

    def at(self, frame):
        before = max(f for f in self.frames if f <= frame)
        after = min((f for f in self.frames if f >= frame), default=before)
        a, b = self.frames[before], self.frames[after]
        return a if before == after else a + (b - a) * (frame - before) / (after - before)


def speak(cues):
    keys = {"open": Key(), "wide": Key()}
    face = MagicMock()
    face.data.shape_keys.key_blocks = keys
    visemes(face, [dict(zip(("start", "end", "value"), c)) for c in cues], {"A": "open", "B": "wide"}, 24)
    return keys["open"], keys["wide"]


# Back-to-back cues hold at full strength until the next shape starts.
mouth, wide = speak([(0, .25, "A"), (.25, .5, "B"), (.5, .54, "A"), (.54, .8, "B")])
assert [mouth.at(f) for f in range(1, 7)] == [1] * 6, mouth.frames
assert [wide.at(f) for f in range(7, 13)] == [1] * 6, wide.frames
assert mouth.at(13) == 1 and wide.at(13) == 0, "one-frame sounds must be visible"
assert mouth.at(7) == 0 and wide.at(14) == 1 and wide.at(20) == 0
# Sounds shorter than a frame still get one each, and silence closes the mouth.
mouth, wide = speak([(0, .01, "A"), (.01, .02, "B"), (.5, .75, "A")])
assert mouth.at(1) == 1 and wide.at(2) == 1 and mouth.at(2) == 0
assert mouth.at(12) == 0 and mouth.at(13) == 1 and wide.at(12) == 0


def chunk(name, data):
    return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))


with tempfile.TemporaryDirectory() as d:
    root = Path(d)
    source = root / "scene.py"
    source.write_text("from helpers import staging")
    files = _helper_dependencies([str(source)])
    assert "staging.py" in files and "terrain.py" not in files
    source.write_text("from helpers import terrain")
    terrain = _helper_dependencies([str(source)])
    assert terrain is None or "terrain.py" in terrain
    source.write_text("import importlib; importlib.import_module(name)")
    assert _helper_dependencies([str(source)]) is None

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    png = bytes.fromhex("89504e470d0a1a0a") + chunk(b"IHDR", header)
    png += chunk(b"IDAT", zlib.compress(bytes(4))) + chunk(b"IEND", b"")
    good = root / "frame_0001.png"
    partial = root / "frame_0002.png"
    good.write_bytes(png)
    partial.write_bytes(png[:-6])
    discard_partial(d, 1, 3, 1, 1)
    assert good.read_bytes() == png and not partial.exists()
    discard_partial(d, 1, 3, 2, 1)
    assert not good.exists()
print("PASS helper reachability, mouth shapes and partial PNG recovery")
