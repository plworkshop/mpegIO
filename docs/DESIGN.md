# mpegIO — Design system

**Philosophy:** clean by default, powerful on demand. One clear action per screen;
extra tools appear only when asked for. Motion is spring-based — never linear.

## Color
Both palettes are built around acid orange `#FF5A1F` — the only loud color.

| Token | Dark — neutral black | Light — graphite gray | Use |
|---|---|---|---|
| `--bg-0` | `#0A0A0B` | `#D8D8D5` | window ground |
| `--bg-1` | `#111113` | `#E6E6E3` | cards, panels |
| `--bg-2` | `#18181B` | `#CDCDC9` | hover, fills |
| `--text-1` | `#F5F5F4` | `#1A1A18` | primary text |
| `--text-2` | `#A3A3A8` | `#4A4A46` | secondary |
| `--text-3` | `#5E5E66` | `#77776F` | hints |
| `--accent` | `#FF5A1F` | `#FF5A1F` | acid orange |
| `--accent-text` | `#FF6A2C` | `#BD3F08` | links (contrast on light) |
| `--ok` | `#C6FF3D` | `#3B8A00` | success |

- Dark is a neutral, near-black graphite; the orange is the only warm color in it.
- Light is gray, not white: cards a touch lighter than the ground give soft relief; orange on
  gray reads as premium hardware rather than a web page.
- Hairlines and tints use `rgba(var(--ink), a)`; shadows `rgba(var(--shadow), calc(a * var(--shadow-k)))`.

## Type
- **Geist Variable** — UI. Display sizes tight tracking (-0.03em), weight 600–700.
- **Geist Mono** — formats, sizes, timecodes, numbers.

## Motion (`src/lib/motion.ts`)
| Name | Spring | Use |
|---|---|---|
| `snappy` | stiffness 520, damping 34 | buttons, chips, selection |
| `smooth` | stiffness 260, damping 28 | cards, panels, layout |
| `bouncy` | stiffness 380, damping 18 | drop feedback, success |
Enter = fade + 8–16 px rise + slight scale. Exit is faster than enter. Respects
`prefers-reduced-motion`.

## Radius & spacing
Radius 10 / 16 / 28 (chip / panel / hero card). Spacing on a 4 px grid.

## Signature moments
- **Drop portal** (`DropZone`): stacked cards + corner brackets. Hover fans the cards, pushes the
  brackets out and streams glowing file icons / format badges along curved paths into the card;
  dragging files over the window doubles the stream and the copy becomes "Release to add".
- **Specular edge** (`SpecularEdge`): one acid-orange glass rim that catches light — a highlight glides
  toward the cursor with a faint counter-glint opposite; calm at rest, bright and glowing on hover.
- **Absorb**: icons drift in, slow down near the card and dissolve at its rim; the rim glows
  softly (at most about twice a second). Calm by design — few icons, no impacts.
- **Tilt**: the whole stack leans toward the cursor in 3D (up to 6° on hover).
- **Card → node morph**: the drop card becomes the graph's source node (shared `layoutId`), then
  branches draw out to the formats one after another.
- **Format graph** (`FormatGraph`): hover lights a branch and dims the rest; the chosen node opens
  sideways with quality + Convert; while converting a comet runs along the branch and the node
  shows progress; done → "Show in folder".
- **Edit drawer**: on images, an "Edit" drawer slides out from under the source card — editing
  belongs to the file; formats branch off to the right.
- Reduced motion: no particles, the specular highlight follows instantly.
