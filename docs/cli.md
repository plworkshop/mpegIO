# `mpegio` — command line and MCP server

The same engine as the desktop app: the same formats, social presets and edits, and the same
rule that outputs never overwrite anything (a new name gets a number).

The Windows installer puts `mpegio.exe` in the app's `bin` folder and adds that folder to
your PATH (per user; uninstalling removes it again). Open a new terminal after installing and
`mpegio` works anywhere. Only `bin` goes on PATH — the app's own FFmpeg stays off it.

From source:

```
cargo build --release -p mpegio-cli      # → target/release/mpegio-cli(.exe); rename it to mpegio
```

FFmpeg is taken from next to `mpegio` or one folder up (installed app), from
`MPEGIO_FFMPEG_DIR`, or from `PATH`.

## Commands

```
mpegio convert <files or folders…> --to <format> [options]
mpegio info <files or folders…> [--json]
mpegio formats [image|video|audio] [--json]
mpegio presets [--json]
mpegio mcp [--allow <folder>]…
```

Examples:

```
mpegio convert holiday.mov --to mp4
mpegio convert clip.mp4 --to mp4 --preset instagram/story --trim 0:05-0:20 --fade-in 0.5
mpegio convert wide.mp4 --to mp4 --preset instagram/story --background blur --scale 1.2 --radius 0.05
mpegio convert talk.mp4 --to mp3 --normalize --trim 1:00- --speed 1.25
mpegio convert ./photos --to webp --preset x/post-square --out ./for-x
mpegio convert promo.mp4 --to mp4 --look cinematic --music track.mp3 --watermark logo.png
mpegio info clip.mp4 --json
```

| Option | |
| --- | --- |
| `--to` | target format (`mpegio formats`) |
| `--quality` | quality id; default: the format's best |
| `--out` | output folder; default: next to each file |
| `--preset platform/preset` | centered crop to the preset's shape, scaled to its size (never up) |
| `--background black\|blur` | with `--preset`, video: the whole video on black or on a blurred copy of itself, at exactly the preset's size |
| `--scale 0.25…4` | with `--background`: size of the video on it (1 = all of it fits the frame) |
| `--radius 0…0.5` | with `--background`: rounded corners of the video, as a part of its shorter side (0.5 = fully round) |
| `--rotate 90\|180\|270`, `--flip h\|v\|hv` | images and video |
| `--trim start-end` | keep a part; repeat to keep several, played in order (`0:05-0:20`, `10-`, `-1:00`) |
| `--speed 0.25…4` | video and audio; the sound keeps its pitch |
| `--volume 0…2`, `--mute`, `--normalize` | sound; normalize = −14 LUFS |
| `--fade-in s`, `--fade-out s` | from / to black (and silence) |
| `--look name` | colour look for video: vivid, warm, cool, mono, vintage, cinematic, fade, noir, vhs |
| `--music file` | a sound under the whole result, fading in and out (`--music-volume 0…1`, default 0.6) |
| `--watermark logo.png` | a PNG logo bottom-right for the whole video (`--watermark-size` 0.05…0.5 of the width) |
| `--strip-metadata` | drop date and camera info (location is always dropped) |
| `--no-gpu` | encode on the CPU |
| `--json` | machine-readable results |

Exit codes: 0 — everything converted, 1 — some files failed, 2 — usage error.

## MCP server (AI agents)

`mpegio mcp` speaks the Model Context Protocol on stdin / stdout. Tools: `list_formats`,
`list_presets`, `inspect_media`, `convert_media` (the options above, as JSON — music and
watermark files must be inside the allowed folders too:
`{"paths": ["clip.mp4"], "to": "mp4", "preset": "instagram/story", "trim": [{"start": 5, "end": 20}]}`).

Long conversions report progress (`notifications/progress`) when the client sends a
`progressToken`.

It only touches files inside the folders given with `--allow` (default: the folder it was
started in). Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "mpegio": {
      "command": "mpegio",
      "args": ["mcp", "--allow", "C:\\Users\\me\\Videos", "--allow", "C:\\Users\\me\\Pictures"]
    }
  }
}
```

Claude Code: `claude mcp add mpegio -- mpegio mcp --allow ~/Videos`.
