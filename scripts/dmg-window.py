#!/usr/bin/python3
"""Lay out the window of the Mac disk image: background, icon places and sizes.

    python3 scripts/dmg-window.py FOLDER    (macOS; release-mac.command runs it)

FOLDER is what the image is made from. This adds .background.tiff (src-tauri/dmg, 1x + 2x) and
the .DS_Store that Finder reads the layout from. Writing the file ourselves needs no Finder, and
leaves out its "pBBk" record: since macOS 26.2 the background is lost on other Macs because of it.
Finder always draws the names in black on a picture, so the background has to stay light.
"""
from pathlib import Path
import plistlib
import struct
import subprocess
import sys

VOLUME = "mpegIO"
BACKGROUND = ".background.tiff"
ART = Path(__file__).resolve().parent.parent / "src-tauri" / "dmg"

# In points, from the top left of the picture. Keep in step with src-tauri/dmg/background.html.
WINDOW = (660, 400)
TITLE_BAR = 28
ICON = 112
TEXT = 13
ICONS = {"mpegIO.app": (158, 212), "Applications": (470, 212)}
GROUND = 0xDE / 255, 0xDE / 255, 0xDB / 255


def alias(volume, name):
    """An alias record (version 2) to a file at the top of the volume. Finder finds it by these
    names; the file id and the dates can't be known before the image exists."""
    date = 0xE0000000  # seconds since 1904
    head = struct.pack(
        ">h28pI2shI64pII4s4shhI2s10s", 0, volume.encode(), date, b"H+", 0, 2, name.encode(), 0x10000, date,
        b"\0" * 4, b"\0" * 4, -1, -1, 0, b"\0" * 2, b"\0" * 10)
    tags = [
        (0, volume.encode()),
        (16, struct.pack(">Q", date << 16)),
        (17, struct.pack(">Q", date << 16)),
        (2, f"{volume}:{name}".encode()),
        (14, struct.pack(">h", len(name)) + name.encode("utf-16-be")),
        (15, struct.pack(">h", len(volume)) + volume.encode("utf-16-be")),
        (18, f"/{name}".encode()),
        (19, f"/Volumes/{volume}".encode()),
    ]
    body = b"".join(struct.pack(">hh", tag, len(v)) + v + b"\0" * (len(v) & 1) for tag, v in tags)
    body = head + body + struct.pack(">hh", -1, 0)
    return struct.pack(">4shh", b"\0" * 4, len(body) + 8, 2) + body


def records():
    def blob(value):
        return b"blob" + struct.pack(">I", len(value)) + value

    def plist(value):
        return blob(plistlib.dumps(value, fmt=plistlib.FMT_BINARY))

    window = {
        "WindowBounds": f"{{{{200, 200}}, {{{WINDOW[0]}, {WINDOW[1] + TITLE_BAR}}}}}",
        "ContainerShowSidebar": False, "PreviewPaneVisibility": False, "ShowPathbar": False,
        "ShowSidebar": False, "ShowStatusBar": False, "ShowTabView": False, "ShowToolbar": False,
        "SidebarWidth": 180,
    }
    # Finder drops the picture and the icon size if the colors or axTextSize are missing.
    view = {
        "viewOptionsVersion": 1, "arrangeBy": "none", "labelOnBottom": True,
        "backgroundType": 2, "backgroundImageAlias": alias(VOLUME, BACKGROUND),
        "backgroundColorRed": GROUND[0], "backgroundColorGreen": GROUND[1], "backgroundColorBlue": GROUND[2],
        "iconSize": float(ICON), "textSize": float(TEXT), "axTextSize": float(TEXT),
        "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0,
        "scrollPositionX": 0.0, "scrollPositionY": 0.0,
        "showIconPreview": False, "showItemInfo": False,
    }
    found = [
        (".", b"bwsp", plist(window)),
        (".", b"icvl", b"type" + b"icnv"),
        (".", b"icvp", plist(view)),
        (".", b"vSrn", b"long" + struct.pack(">I", 1)),
    ]
    for name, (x, y) in ICONS.items():
        found.append((name, b"Iloc", blob(struct.pack(">IIII", x, y, 0xFFFFFFFF, 0xFFFF0000))))
    return sorted(found, key=lambda r: (r[0].lower(), r[1]))


def ds_store():
    """The records as one leaf of Finder's B-tree. Offsets are from byte 4 of the file."""
    found = records()
    leaf = struct.pack(">II", 0, len(found))
    for name, code, value in found:
        leaf += struct.pack(">I", len(name)) + name.encode("utf-16-be") + code + value
    if len(leaf) > 4096:
        sys.exit("dmg-window: the layout doesn't fit into one page.")

    # Blocks: 0 the list of blocks, 1 the tree's head, 2 the leaf. An address is offset | log2(size).
    blocks = {0: (2048, 11), 1: (32, 5), 2: (8192, 13)}
    addresses = [offset | width for offset, width in blocks.values()]
    index = struct.pack(">II", len(addresses), 0) + struct.pack(">256I", *addresses, *[0] * (256 - len(addresses)))
    index += struct.pack(">IB4sI", 1, 4, b"DSDB", 1)
    used = [0, 1, 2, 3, 4, 31] + [width for _, width in blocks.values()]
    for width in range(32):
        index += struct.pack(">I", 0) if width in used else struct.pack(">II", 1, 1 << width)

    data = bytearray(4 + 8192 + 8192)
    data[0:36] = struct.pack(">I4sIII", 1, b"Bud1", 2048, 2048, 2048) + bytes.fromhex("0000100c000000870000200b00000000")
    for block, content in ((0, index), (1, struct.pack(">5I", 2, 0, len(found), 1, 4096)), (2, leaf)):
        at = 4 + blocks[block][0]
        data[at:at + len(content)] = content
    return bytes(data)


if __name__ == "__main__":
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_dir():
        sys.exit("Usage: dmg-window.py FOLDER")
    folder = Path(sys.argv[1])
    (folder / ".DS_Store").write_bytes(ds_store())
    subprocess.check_call(["/usr/bin/tiffutil", "-cathidpicheck", ART / "background.png", ART / "background@2x.png",
                           "-out", folder / BACKGROUND])
