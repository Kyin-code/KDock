# Python analyzer packages

[Credits](README.md) · [KDock](../../README.md) · [中文](../../README.zh-CN.md)

[pyproject.toml](../../tools/bingraph/pyproject.toml) defines the local launcher. [uv.lock](../../tools/bingraph/uv.lock) and [requirements.txt](../../tools/bingraph/requirements.txt) pin the external packages. Windows CPython installs 77 of the 79 entries. The environment markers exclude uvloop on Windows and reserve httpx2-jsfetch for Emscripten.

See the [analyzer notices](../../tools/bingraph/THIRD_PARTY_NOTICES.md) and [supplementary license texts](../../tools/bingraph/EXTRA_LICENSES.txt). The license column uses distribution metadata and included license files. Native components can have additional terms. In particular, see [LibVEX](https://github.com/angr/vex) and the [Unicorn engine](https://github.com/unicorn-engine/unicorn/tree/2.1.4).

| Package | Version | Scope | Upstream repository | License |
| --- | --- | --- | --- | --- |
| [angr](https://pypi.org/project/angr/10.0.4/) | 10.0.4 | Direct | [angr/angr](https://github.com/angr/angr) | BSD-2-Clause |
| [angr-data](https://pypi.org/project/angr-data/0.2.0/) | 0.2.0 | Transitive | [angr/angr-data](https://github.com/angr/angr-data) | BSD-2-Clause |
| [annotated-doc](https://pypi.org/project/annotated-doc/0.0.5/) | 0.0.5 | Transitive | [fastapi/annotated-doc](https://github.com/fastapi/annotated-doc) | MIT |
| [annotated-types](https://pypi.org/project/annotated-types/0.8.0/) | 0.8.0 | Transitive | [annotated-types/annotated-types](https://github.com/annotated-types/annotated-types) | MIT |
| [anyio](https://pypi.org/project/anyio/4.15.1/) | 4.15.1 | Transitive | [agronholm/anyio](https://github.com/agronholm/anyio) | MIT |
| [archinfo](https://pypi.org/project/archinfo/10.0.4/) | 10.0.4 | Transitive | [angr/archinfo](https://github.com/angr/archinfo) | BSD-2-Clause |
| [arpy](https://pypi.org/project/arpy/1.1.1/) | 1.1.1 | Transitive | [viraptor/arpy](https://github.com/viraptor/arpy) | Simplified BSD |
| [bitarray](https://pypi.org/project/bitarray/3.12.3/) | 3.12.3 | Transitive | [ilanschnell/bitarray](https://github.com/ilanschnell/bitarray) | PSF-2.0 |
| [bitstring](https://pypi.org/project/bitstring/4.4.0/) | 4.4.0 | Transitive | [scott-griffiths/bitstring](https://github.com/scott-griffiths/bitstring) | MIT |
| [cachetools](https://pypi.org/project/cachetools/7.2.5/) | 7.2.5 | Transitive | [tkem/cachetools](https://github.com/tkem/cachetools) | MIT |
| [capstone](https://pypi.org/project/capstone/5.0.9/) | 5.0.9 | Transitive | [capstone-engine/capstone](https://github.com/capstone-engine/capstone) | BSD-3-Clause |
| [cart](https://pypi.org/project/cart/1.2.3/) | 1.2.3 | Transitive | [CybercentreCanada/cart](https://github.com/CybercentreCanada/cart) | MIT |
| [cffi](https://pypi.org/project/cffi/2.1.1/) | 2.1.1 | Transitive | [python-cffi/cffi](https://github.com/python-cffi/cffi) | MIT-0 |
| [cle](https://pypi.org/project/cle/10.0.4/) | 10.0.4 | Transitive | [angr/cle](https://github.com/angr/cle) | BSD-2-Clause |
| [click](https://pypi.org/project/click/8.5.0/) | 8.5.0 | Transitive | [pallets/click](https://github.com/pallets/click) | BSD-3-Clause |
| [colorama](https://pypi.org/project/colorama/0.4.6/) | 0.4.6 | Transitive | [tartley/colorama](https://github.com/tartley/colorama) | BSD-3-Clause |
| [cxxfilt](https://pypi.org/project/cxxfilt/0.3.0/) | 0.3.0 | Transitive | [afq984/python-cxxfilt](https://github.com/afq984/python-cxxfilt) | BSD |
| [cxxheaderparser](https://pypi.org/project/cxxheaderparser/2.2.0/) | 2.2.0 | Transitive | [robotpy/cxxheaderparser](https://github.com/robotpy/cxxheaderparser) | BSD-3-Clause |
| [fastapi](https://pypi.org/project/fastapi/0.162.0/) | 0.162.0 | Direct | [fastapi/fastapi](https://github.com/fastapi/fastapi) | MIT |
| [future](https://pypi.org/project/future/1.0.0/) | 1.0.0 | Transitive | [PythonCharmers/python-future](https://github.com/PythonCharmers/python-future) | MIT |
| [gitdb](https://pypi.org/project/gitdb/4.0.12/) | 4.0.12 | Transitive | [gitpython-developers/gitdb](https://github.com/gitpython-developers/gitdb) | BSD License |
| [gitpython](https://pypi.org/project/gitpython/3.2.1/) | 3.2.1 | Transitive | [gitpython-developers/GitPython](https://github.com/gitpython-developers/GitPython) | BSD-3-Clause |
| [graphviz](https://pypi.org/project/graphviz/0.21/) | 0.21 | Transitive | [xflr6/graphviz](https://github.com/xflr6/graphviz) | MIT |
| [h11](https://pypi.org/project/h11/0.16.0/) | 0.16.0 | Transitive | [python-hyper/h11](https://github.com/python-hyper/h11) | MIT |
| [httpcore2](https://pypi.org/project/httpcore2/2.16.0/) | 2.16.0 | Transitive | [pydantic/httpx2](https://github.com/pydantic/httpx2) | BSD-3-Clause |
| [httptools](https://pypi.org/project/httptools/0.9.0/) | 0.9.0 | Transitive | [MagicStack/httptools](https://github.com/MagicStack/httptools) | MIT |
| [httpx2](https://pypi.org/project/httpx2/2.16.0/) | 2.16.0 | Transitive | [pydantic/httpx2](https://github.com/pydantic/httpx2) | BSD-3-Clause |
| [httpx2-jsfetch](https://pypi.org/project/httpx2-jsfetch/1.0/) | 1.0 | Other targets | [pydantic/httpx2](https://github.com/pydantic/httpx2) | BSD-3-Clause |
| [idna](https://pypi.org/project/idna/3.20/) | 3.20 | Transitive | [kjd/idna](https://github.com/kjd/idna) | BSD-3-Clause |
| [jinja2](https://pypi.org/project/jinja2/3.1.6/) | 3.1.6 | Transitive | [pallets/jinja](https://github.com/pallets/jinja) | BSD-3-Clause |
| [lmdb](https://pypi.org/project/lmdb/3.0.0/) | 3.0.0 | Transitive | [jnwatson/py-lmdb](https://github.com/jnwatson/py-lmdb) | OLDAP-2.8 |
| [loguru](https://pypi.org/project/loguru/0.7.3/) | 0.7.3 | Transitive | [Delgan/loguru](https://github.com/Delgan/loguru) | MIT |
| [markdown-it-py](https://pypi.org/project/markdown-it-py/4.2.0/) | 4.2.0 | Transitive | [executablebooks/markdown-it-py](https://github.com/executablebooks/markdown-it-py) | MIT |
| [markupsafe](https://pypi.org/project/markupsafe/3.0.4/) | 3.0.4 | Transitive | [pallets/markupsafe](https://github.com/pallets/markupsafe) | BSD-3-Clause |
| [mdurl](https://pypi.org/project/mdurl/0.1.2/) | 0.1.2 | Transitive | [executablebooks/mdurl](https://github.com/executablebooks/mdurl) | MIT |
| [minidump](https://pypi.org/project/minidump/0.0.24/) | 0.0.24 | Transitive | [skelsec/minidump](https://github.com/skelsec/minidump) | MIT |
| [mpmath](https://pypi.org/project/mpmath/1.3.0/) | 1.3.0 | Transitive | [mpmath/mpmath](https://github.com/mpmath/mpmath) | BSD |
| [msgspec](https://pypi.org/project/msgspec/0.22.0/) | 0.22.0 | Transitive | [msgspec/msgspec](https://github.com/msgspec/msgspec) | BSD-3-Clause |
| [mulpyplexer](https://pypi.org/project/mulpyplexer/0.9/) | 0.9 | Transitive | [zardus/mulpyplexer](https://github.com/zardus/mulpyplexer) | BSD |
| [networkx](https://pypi.org/project/networkx/3.7/) | 3.7 | Direct | [networkx/networkx](https://github.com/networkx/networkx) | BSD-3-Clause |
| [opentelemetry-api](https://pypi.org/project/opentelemetry-api/1.45.1/) | 1.45.1 | Transitive | [open-telemetry/opentelemetry-python](https://github.com/open-telemetry/opentelemetry-python/tree/main/opentelemetry-api) | Apache-2.0 |
| [pefile](https://pypi.org/project/pefile/2024.8.26/) | 2024.8.26 | Transitive | [erocarrera/pefile](https://github.com/erocarrera/pefile) | MIT |
| [platformdirs](https://pypi.org/project/platformdirs/4.13.5/) | 4.13.5 | Transitive | [tox-dev/platformdirs](https://github.com/tox-dev/platformdirs) | MIT |
| [protobuf](https://pypi.org/project/protobuf/7.36.2/) | 7.36.2 | Transitive | [protocolbuffers/protobuf](https://github.com/protocolbuffers/protobuf) | 3-Clause BSD License |
| [psutil](https://pypi.org/project/psutil/7.2.2/) | 7.2.2 | Transitive | [giampaolo/psutil](https://github.com/giampaolo/psutil) | BSD-3-Clause |
| [pybingraph](https://pypi.org/project/pybingraph/0.2.5/) | 0.2.5 | Direct | [manelfx/pybingraph](https://github.com/manelfx/pybingraph) | BSD-2-Clause |
| [pycparser](https://pypi.org/project/pycparser/3.11/) | 3.11 | Direct | [eliben/pycparser](https://github.com/eliben/pycparser) | BSD-3-Clause |
| [pycryptodome](https://pypi.org/project/pycryptodome/4.2.0/) | 4.2.0 | Transitive | [Legrandin/pycryptodome](https://github.com/Legrandin/pycryptodome) | BSD-2-Clause AND Unlicense AND MIT |
| [pydantic](https://pypi.org/project/pydantic/2.14.1/) | 2.14.1 | Transitive | [pydantic/pydantic](https://github.com/pydantic/pydantic) | MIT |
| [pydantic-core](https://pypi.org/project/pydantic-core/2.50.1/) | 2.50.1 | Transitive | [pydantic/pydantic](https://github.com/pydantic/pydantic) | MIT |
| [pydantic-settings](https://pypi.org/project/pydantic-settings/2.16.1/) | 2.16.1 | Transitive | [pydantic/pydantic-settings](https://github.com/pydantic/pydantic-settings) | MIT |
| [pydemumble](https://pypi.org/project/pydemumble/0.1.3/) | 0.1.3 | Transitive | [angr/pydemumble](https://github.com/angr/pydemumble) | BSD-2-Clause |
| [pydot](https://pypi.org/project/pydot/4.0.1/) | 4.0.1 | Direct | [pydot/pydot](https://github.com/pydot/pydot) | MIT |
| [pyelftools](https://pypi.org/project/pyelftools/0.33/) | 0.33 | Transitive | [eliben/pyelftools](https://github.com/eliben/pyelftools) | Public domain |
| [pygments](https://pypi.org/project/pygments/2.21.0/) | 2.21.0 | Transitive | [pygments/pygments](https://github.com/pygments/pygments) | BSD-2-Clause |
| [pyparsing](https://pypi.org/project/pyparsing/3.3.3/) | 3.3.3 | Transitive | [pyparsing/pyparsing](https://github.com/pyparsing/pyparsing) | MIT |
| [pypcode](https://pypi.org/project/pypcode/4.0.1/) | 4.0.1 | Transitive | [angr/pypcode](https://github.com/angr/pypcode) | BSD-2-Clause AND Apache-2.0 AND Zlib |
| [python-dotenv](https://pypi.org/project/python-dotenv/1.2.4/) | 1.2.4 | Transitive | [theskumar/python-dotenv](https://github.com/theskumar/python-dotenv) | BSD-3-Clause |
| [pyvex](https://pypi.org/project/pyvex/10.0.4/) | 10.0.4 | Transitive | [angr/pyvex](https://github.com/angr/pyvex) | BSD-2-Clause AND GPL-2.0-or-later (metadata) · LibVEX GPL-3.0-or-later |
| [pyxbe](https://pypi.org/project/pyxbe/1.0.4/) | 1.0.4 | Transitive | [mborgerson/pyxbe](https://github.com/mborgerson/pyxbe) | MIT |
| [pyxdia](https://pypi.org/project/pyxdia/0.1.1/) | 0.1.1 | Transitive | [mborgerson/xdia](https://github.com/mborgerson/xdia) | MIT |
| [pyyaml](https://pypi.org/project/pyyaml/6.0.3/) | 6.0.3 | Transitive | [yaml/pyyaml](https://github.com/yaml/pyyaml) | MIT |
| [rich](https://pypi.org/project/rich/15.0.0/) | 15.0.0 | Transitive | [Textualize/rich](https://github.com/Textualize/rich) | MIT |
| [smmap](https://pypi.org/project/smmap/5.0.3/) | 5.0.3 | Transitive | [gitpython-developers/smmap](https://github.com/gitpython-developers/smmap) | BSD-3-Clause |
| [sortedcontainers](https://pypi.org/project/sortedcontainers/2.4.0/) | 2.4.0 | Transitive | [grantjenks/python-sortedcontainers](https://github.com/grantjenks/python-sortedcontainers) | Apache 2.0 |
| [starlette](https://pypi.org/project/starlette/1.10.0/) | 1.10.0 | Transitive | [Kludex/starlette](https://github.com/Kludex/starlette) | BSD-3-Clause |
| [sympy](https://pypi.org/project/sympy/1.14.0/) | 1.14.0 | Transitive | [sympy/sympy](https://github.com/sympy/sympy) | BSD |
| [tibs](https://pypi.org/project/tibs/0.5.7/) | 0.5.7 | Transitive | [scott-griffiths/tibs](https://github.com/scott-griffiths/tibs) | MIT |
| [truststore](https://pypi.org/project/truststore/0.10.5/) | 0.10.5 | Transitive | [sethmlarson/truststore](https://github.com/sethmlarson/truststore) | MIT |
| [typing-extensions](https://pypi.org/project/typing-extensions/4.16.0/) | 4.16.0 | Transitive | [python/typing_extensions](https://github.com/python/typing_extensions) | PSF-2.0 |
| [typing-inspection](https://pypi.org/project/typing-inspection/0.4.4/) | 0.4.4 | Transitive | [pydantic/typing-inspection](https://github.com/pydantic/typing-inspection) | MIT |
| [uefi-firmware](https://pypi.org/project/uefi-firmware/1.16/) | 1.16 | Transitive | [theopolis/uefi-firmware-parser](https://github.com/theopolis/uefi-firmware-parser) | BSD-3-Clause |
| [unicorn](https://pypi.org/project/unicorn/2.1.4/) | 2.1.4 | Direct | [unicorn-engine/unicorn](https://github.com/unicorn-engine/unicorn) | BSD metadata · native engine GPLv2 |
| [uvicorn](https://pypi.org/project/uvicorn/0.54.0/) | 0.54.0 | Transitive | [Kludex/uvicorn](https://github.com/Kludex/uvicorn) | BSD-3-Clause |
| [uvloop](https://pypi.org/project/uvloop/0.23.0/) | 0.23.0 | Other targets | [MagicStack/uvloop](https://github.com/MagicStack/uvloop) | MIT OR Apache-2.0 |
| [watchfiles](https://pypi.org/project/watchfiles/1.3.0/) | 1.3.0 | Transitive | [samuelcolvin/watchfiles](https://github.com/samuelcolvin/watchfiles) | MIT |
| [websockets](https://pypi.org/project/websockets/17.3/) | 17.3 | Transitive | [python-websockets/websockets](https://github.com/python-websockets/websockets) | BSD-3-Clause |
| [win32-setctime](https://pypi.org/project/win32-setctime/1.2.1/) | 1.2.1 | Transitive | [Delgan/win32-setctime](https://github.com/Delgan/win32-setctime) | MIT license |
| [z3-solver](https://pypi.org/project/z3-solver/5.1.0.0/) | 5.1.0.0 | Transitive | [Z3Prover/z3](https://github.com/Z3Prover/z3) | MIT License |
