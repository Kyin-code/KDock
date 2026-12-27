"""Offline Intel HEX fixtures. Run from src with python -B -m unittest bingraph_native.test_intel_hex."""
from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace as NS
from unittest import TestCase
from unittest.mock import patch
import importlib
import os
import sys

from .intel_hex import HexError, load_hex, parse_hex
from .launcher import _load_project


def record(kind, data=b"", addr=0):
    raw = bytes([len(data)]) + addr.to_bytes(2, "big") + bytes([kind]) + data
    return ":" + (raw + bytes([-sum(raw) & 255])).hex() + "\n"


BASE = 0x08000000
ENTRY = BASE + 9
DATA = b"\x00\x20\x00\x20" + ENTRY.to_bytes(4, "little") + b"\x70\x47"
VALID = record(4, b"\x08\x00") + record(0, DATA) + record(5, ENTRY.to_bytes(4, "big")) + record(1)


class IntelHexTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "板.hex"
        self.path.write_text(VALID, encoding="ascii")

    def test_real_bytes_high_address_and_sparse_segments(self):
        self.assertEqual(parse_hex(self.path), ([(BASE, DATA)], ENTRY))
        self.path.write_text(VALID.replace(record(1), record(0, b"ab", 0x1000) + record(1)))
        blob, opts = load_hex(self.path, lambda b, **kw: (b.read(), kw["main_opts"]), {})
        self.assertEqual(blob, DATA + b"ab")
        self.assertEqual(opts["segments"], [(0, BASE, 10), (10, BASE + 0x1000, 2)])
        self.assertEqual(opts["entry_point"], ENTRY)
        self.assertEqual(opts["arch"], "ARMCortexM")

    def test_segment_mode_and_explicit_architecture_entry(self):
        self.path.write_text(record(2, b"\x10\x00") + record(0, b"1234") + record(1))
        with self.assertRaisesRegex(HexError, "hex_arch"):
            load_hex(self.path, None, {})
        with self.assertRaisesRegex(HexError, "hex_entry"):
            load_hex(self.path, None, {"arch": "ARMEL"})
        opts = load_hex(self.path, lambda _, **kw: kw["main_opts"], {"arch": "ARMEL", "entry": "0x10000"})
        self.assertEqual(opts["entry_point"], 0x10000)
        self.assertEqual(opts["base_addr"], 0x10000)

    def test_both_routes_and_axf_control_with_injected_analyzer(self):
        app = NS(routes=[], mount=lambda *a, **kw: None)
        handlers = {}

        def register(path, **kwargs):
            def bind(fn):
                handlers[path] = fn
                return fn
            return bind

        def project(stream, **kwargs):
            if isinstance(stream, str):
                self.assertTrue(stream.endswith(".axf"))
                return NS(entry=ENTRY)
            self.assertEqual(stream.read(), DATA)
            return NS(entry=kwargs["main_opts"]["entry_point"])

        app.get = register
        api = NS(load_project=_load_project, resolve_under_root=lambda root, path: root / path,
                 get_settings=lambda: NS(root=self.path.parent))
        modules = {
            "angr": NS(Project=project),
            "bingraph.api": NS(app=api),
            "bingraph.core.outputs": NS(validate_text_cfg_format=None),
            "fastapi": NS(Query=lambda default, **kw: default),
            "fastapi.responses": NS(HTMLResponse=None, Response=None,
                                    JSONResponse=lambda data, status_code=200: (status_code, data)),
            "fastapi.staticfiles": NS(StaticFiles=lambda **kw: None),
            "networkx": NS(descendants=lambda graph, entry: set()),
            "pydot": NS(Dot=None, Edge=None, Node=None),
        }

        class Graph(set):
            nodes = [ENTRY]

            def edges(self):
                return []

        func = NS(name="main", size=2, blocks=[], get_call_sites=lambda: [])
        cfg = NS(functions={ENTRY: func})
        with patch.dict(sys.modules, modules), patch.dict(os.environ, {
            "BINGRAPH_NATIVE_HEX_OPTIONS": "", "BINGRAPH_NATIVE_BLOB_SPECS": "",
        }):
            cg = importlib.import_module(".callgraph", __package__)
            cg.install_routes(app)
            fake = {
                "_callgraph_data": lambda p: (cfg, Graph([p.entry])),
                "_augmented_callgraph": lambda p, c, g: g,
                "_symbol_direct_calls": lambda p, c: {},
                "_symbol_sizes": lambda p: {},
                "_rtos_registration_calls": lambda p, c: {},
                "interrupt_vector_base": lambda p, c: BASE,
            }
            with patch.multiple(cg, **fake):
                for endpoint in ("/api/functions/json", "/api/runtime/json"):
                    handle = handlers[endpoint]
                    self.path.write_text(VALID)
                    for filename in (self.path.name, "板.axf"):
                        status, data = handle(filename)
                        self.assertEqual(status, 200, data)
                        self.assertEqual(data["nodes"][0]["addr"], "8000009")
                    for text, reason in [
                        (VALID.replace("0800", "0801", 1), "hex_checksum"),
                        (VALID[2:], "hex_format"),
                        (VALID.removesuffix(record(1)), "hex_incomplete"),
                        (record(0, b"abc") + record(1), "hex_arch"),
                        (record(0, DATA) + record(0, DATA) + record(1), "hex_overlap"),
                    ]:
                        self.path.write_text(text)
                        self.assertEqual(handle(self.path.name), (422, {"code": reason}))
