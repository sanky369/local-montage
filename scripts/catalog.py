"""Build a searchable asset inventory with content IDs. Never follows symlinks."""
import hashlib,json,sys
from pathlib import Path

def catalog(root, query=""):
    for file in sorted(root.rglob("*")):
        if file.suffix.lower() not in {'.glb','.fbx','.blend','.obj','.png','.jpg','.exr','.wav','.mp3','.hdr','.svg','.webp','.mp4'}:
            continue
        if not file.resolve().is_relative_to(root.resolve()) or not file.is_file():
            continue
        name=file.relative_to(root).as_posix()
        if query.casefold() in name.casefold():
            with file.open("rb") as stream:
                digest=hashlib.sha256()
                for block in iter(lambda:stream.read(1048576), b''):
                    digest.update(block)
                yield dict(path=name,bytes=file.stat().st_size,sha256=digest.hexdigest())

if __name__=="__main__":
    print(json.dumps(list(catalog(Path(sys.argv[1]),sys.argv[2] if len(sys.argv)>2 else "")),indent=2))
