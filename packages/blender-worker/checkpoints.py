"""Reject partial writes before Blender skips existing PNGs."""
from pathlib import Path
import struct
import zlib


def complete(file, width, height):
    with file.open("rb") as stream:
        if stream.read(8) != b"\x89PNG\r\n\x1a\n":
            return False
        header = data = False
        while chunk := stream.read(8):
            if len(chunk) != 8:
                return False
            length, kind = struct.unpack(">I4s", chunk)
            if length > 256 * 1024 * 1024:
                return False
            payload = stream.read(length)
            if stream.read(4) != struct.pack(">I", zlib.crc32(payload, zlib.crc32(kind))):
                return False
            if kind == b'IHDR':
                header = payload[:8] == struct.pack(">II", width, height)
            if kind == b'IDAT' and payload:
                data = True
            if kind == b'IEND':
                return header and data and length == 0
    return False


def discard_partial(directory, first, last, width, height):
    for n in range(first, last+1):
        file = Path(directory) / f"frame_{n:04d}.png"
        if file.is_file() and not complete(file, width, height):
            file.unlink()
