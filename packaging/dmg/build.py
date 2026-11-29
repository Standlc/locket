"""Build a Finder installer without opening a window or changing Finder preferences."""
from pathlib import Path
import subprocess
import sys

from dmgbuild import build_dmg
from ds_store import DSStore
from mac_alias import Bookmark


def build(app, background, output):
    volume_root = None

    def remember_mount(mount_point, options):
        nonlocal volume_root
        volume_root = Path(mount_point)

    def finish_layout(event):
        if (event["type"], event.get("operation")) != ("operation::finished", "dsstore::create"):
            return
        # Finder also reads the native image bookmark on recent macOS releases.
        data = subprocess.check_output([
            "/usr/bin/xcrun", "swift", str(Path(__file__).with_name("bookmark.swift")),
            str(volume_root / ".background.tiff"),
        ])
        bookmark = Bookmark.from_bytes(data)
        # Additional bookmark tables describe the writable build DMG on the build machine.
        with DSStore.open(str(volume_root / ".DS_Store"), "r+") as store:
            store["."]["pBBk"] = Bookmark([bookmark.tocs[0]])

    settings = {
        "format": "UDZO",
        "filesystem": "HFS+",
        "files": [app],
        "symlinks": {"Applications": "/Applications"},
        "background": background,
        "window_rect": ((160, 140), (640, 360)),
        "icon_locations": {"Locket.app": (166, 220), "Applications": (474, 220)},
        "icon_size": 96,
        "text_size": 14,
        "default_view": "icon-view",
        "show_toolbar": False,
        "show_sidebar": False,
        "include_list_view_settings": False,
        "create_hook": remember_mount,
    }
    build_dmg(output, "Locket", settings=settings, lookForHiDPI=False, callback=finish_layout)


if __name__ == "__main__":
    build(*sys.argv[1:])
