"""Portable entry point bundled with KDock."""
from __future__ import annotations

import os
import sys
from pathlib import Path

# When KDock ships new launcher sources, use those with the already
# installed portable interpreter and its dependencies. Standalone bundles
# keep their original run.py + launcher/ layout.
SOURCE = Path(__file__).resolve().parent
HERE = Path(sys.executable).resolve().parent.parent if (SOURCE / "bingraph_native").is_dir() else SOURCE
PKG = HERE / "site-packages"
LAUNCHER = SOURCE if (SOURCE / "bingraph_native").is_dir() else HERE / "launcher"
sys.path.insert(0, str(PKG))
sys.path.insert(0, str(LAUNCHER))
gv = HERE / "graphviz" / "bin"
if gv.is_dir():
    os.environ.setdefault("BINGRAPH_NATIVE_GRAPHVIZ", str(gv))

from bingraph_native.launcher import main  # noqa: E402

if __name__ == "__main__":
    main()
