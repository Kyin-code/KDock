"""Include the pinned native analyzer sources in KDock release bundles."""
import hashlib
import tomllib
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools/bingraph"
BUNDLE = ROOT / "resources/bingraph"


def main():
    packages = tomllib.loads((TOOLS / "uv.lock").read_text("utf-8"))["package"]
    pins = (TOOLS / "requirements.txt").read_text("utf-8").splitlines()
    notices = (TOOLS / "EXTRA_LICENSES.txt").read_text("utf-8").splitlines()
    target = BUNDLE / "sources"
    target.mkdir(exist_ok=True)
    for name in ("pyvex", "unicorn"):
        package, = (p for p in packages if p["name"] == name)
        version = package["version"]
        installed = BUNDLE / "site-packages" / f"{name}-{version}.dist-info"
        if f"{name}=={version}" not in pins or not installed.is_dir():
            raise ValueError(f"{name} {version} does not match the portable analyzer")
        source = package["sdist"]
        filename = f"{name}-{version}.tar.gz"
        url = source["url"]
        if not url.startswith("https://files.pythonhosted.org/packages/") or not url.endswith("/" + filename):
            raise ValueError(f"Unexpected source URL for {filename}")
        if url not in notices or source["hash"].replace("sha256:", "SHA-256 ") not in notices:
            raise ValueError(f"Update EXTRA_LICENSES.txt for {filename}")
        with urlopen(url, timeout=60) as response:
            data = response.read(source["size"] + 1)
        digest = hashlib.sha256(data).hexdigest()
        if len(data) != source["size"] or f"sha256:{digest}" != source["hash"]:
            raise ValueError(f"Source verification failed for {filename}")
        (target / filename).write_bytes(data)
        print(f"{filename} SHA-256 {digest}")


if __name__ == "__main__":
    main()
