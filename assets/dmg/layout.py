"""Regenerate the Finder layout with ds_store==1.3.4. Normal builds just copy it."""
from pathlib import Path

from ds_store import DSStore

# Use the system background in both light and dark mode. No aliases, bookmarks,
# local paths or Finder scripting permissions are needed for a release build.
with DSStore.open(str(Path(__file__).with_suffix(".dsstore")), "w+") as layout:
    window = layout["."]
    window["vSrn"] = ("long", 1)
    window["icvl"] = ("type", b"icnv")
    window["bwsp"] = {
        "WindowBounds": "{{240, 180}, {540, 260}}",
        "ShowSidebar": False, "ContainerShowSidebar": False,
        "ShowStatusBar": False, "ShowTabView": False,
        "ShowToolbar": False, "ShowPathbar": False, "PreviewPaneVisibility": False,
    }
    window["icvp"] = {
        "viewOptionsVersion": 1, "backgroundType": 0, "arrangeBy": "none",
        "iconSize": 112.0, "textSize": 14.0, "labelOnBottom": True,
        "showIconPreview": True, "showItemInfo": False,
        "scrollPositionX": 0.0, "scrollPositionY": 0.0,
        "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0,
    }
    layout["BoTeam.app"]["Iloc"] = (145, 110)
    layout["Applications"]["Iloc"] = (395, 110)
