"""Version of the app.

Bump __version__ on every user-visible change and add a line to CHANGELOG.md.
build_id() is a short fingerprint of the code on disk: it changes with every edit (committed or not), so it also
shows changes that are not visible at first sight, and it reveals a dashboard that still runs older code."""
import hashlib
from pathlib import Path

__version__ = "1.3.0"

_ROOT = Path(__file__).resolve().parent


def build_id() -> str:
    h = hashlib.sha1()
    files = [*_ROOT.glob("*.py"), *_ROOT.glob("*.html"), *(_ROOT / "web").rglob("*.*")]
    for p in sorted(f for f in files if f.is_file()):
        h.update(p.relative_to(_ROOT).as_posix().encode("utf-8"))
        h.update(p.read_bytes())
    return h.hexdigest()[:7]
