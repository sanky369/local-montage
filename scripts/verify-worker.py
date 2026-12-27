"""Check helper reachability and partial frame recovery without starting Blender."""
import struct
import sys
import tempfile
import zlib
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages" / "blender-worker"))
from checkpoints import discard_partial

with patch.dict(sys.modules, {name: MagicMock() for name in ("bpy", "gpu_setup", "introspect")}):
    from worker import _helper_dependencies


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
print("PASS helper reachability and partial PNG recovery")
