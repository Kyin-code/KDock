"""Bounded Intel HEX loader. Never pass the ASCII file to a raw blob loader."""
from __future__ import annotations

from io import BytesIO
from pathlib import Path
import json
import os
import re


class HexError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def parse_hex(path: Path) -> tuple[list[tuple[int, bytes]], int | None]:
    records = []
    start = None
    upper = 0
    eof = False
    size = 0
    with path.open("rb") as stream:
        while line := stream.readline(530):
            size += len(line)
            if size > 48 * 1024 * 1024 or len(records) >= 500000:
                raise HexError("hex_limit")
            line = line.strip()
            if not line:
                continue
            if eof or not re.fullmatch(rb":[0-9a-fA-F]{10,520}", line) or len(line) % 2 != 1:
                raise HexError("hex_format")
            rec = bytes.fromhex(line[1:].decode("ascii"))
            length, address, kind = rec[0], int.from_bytes(rec[1:3], "big"), rec[3]
            data = rec[4:-1]
            if length != len(data):
                raise HexError("hex_format")
            if sum(rec) % 256:
                raise HexError("hex_checksum")
            if kind == 0:
                if upper + address + length > 1 << 32:
                    raise HexError("hex_format")
                if length:
                    records.append((upper + address, data))
            elif address != 0:
                raise HexError("hex_format")
            elif kind == 1 and length == 0:
                eof = True
            elif kind in (2, 4) and length == 2:
                upper = int.from_bytes(data, "big") << (4 if kind == 2 else 16)
            elif kind in (3, 5) and length == 4:
                value = int.from_bytes(data, "big") if kind == 5 else (
                    (int.from_bytes(data[:2], "big") << 4) + int.from_bytes(data[2:], "big")
                )
                if start is not None and value != start:
                    raise HexError("hex_entry")
                start = value
            else:
                raise HexError("hex_format")
    if not eof or not records:
        raise HexError("hex_incomplete")

    # Preserve addresses without allocating a flat image across sparse gaps.
    segments = []
    for addr, data in sorted(records):
        if not segments or addr > segments[-1][0] + len(segments[-1][1]):
            if len(segments) >= 4096:
                raise HexError("hex_limit")
            segments.append((addr, bytearray(data)))
        elif addr == segments[-1][0] + len(segments[-1][1]):
            segments[-1][1].extend(data)
        else:
            raise HexError("hex_overlap")
    return [(addr, bytes(data)) for addr, data in segments], start

def load_hex(path: Path, project, options: dict | None = None):
    try:
        segments, entry = parse_hex(path)
    except OSError as e:
        raise HexError("hex_file") from e
    if options is None:
        options = json.loads(os.environ.get("BINGRAPH_NATIVE_HEX_OPTIONS") or "{}")
        if options.get("name", "").casefold() != path.name.casefold():
            options = {}
    arch = options.get("arch", "").strip()
    base, first = segments[0]

    def mapped(addr):
        return any(lo <= addr < lo + len(data) for lo, data in segments)

    # Architecture isn't encoded by Intel HEX. Infer Cortex-M only from a
    # plausible initial SRAM stack pointer plus a mapped Thumb reset vector.
    sp = int.from_bytes(first[:4], "little")
    reset = int.from_bytes(first[4:8], "little")
    vector = (len(first) >= 8 and 0x20000000 <= sp < 0x40000000
              and sp % 4 == 0 and reset & 1 and mapped(reset & ~1))
    if not arch:
        if not vector:
            raise HexError("hex_arch")
        arch = "ARMCortexM"
    cortex = arch.lower() == "armcortexm"
    if options.get("entry"):
        try:
            entry = int(options["entry"], 0)
        except ValueError as e:
            raise HexError("hex_entry") from e
    if entry is None and vector and cortex:
        entry = reset
    if entry is None or not mapped(entry & ~1 if cortex else entry):
        raise HexError("hex_entry")
    if cortex:
        entry |= 1
    blob = BytesIO()
    regions = []
    for address, data in segments:
        regions.append((blob.tell(), address, len(data)))
        blob.write(data)
    blob.seek(0)
    try:
        return project(blob, auto_load_libs=False, main_opts={
            "backend": "blob", "arch": arch, "base_addr": base,
            "entry_point": entry, "segments": regions,
        })
    except Exception as e:
        raise HexError("hex_load") from e
