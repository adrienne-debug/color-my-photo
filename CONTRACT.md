# Color My Photo — how the pieces fit

A kids' web app (works on phones, tablets, Android with stylus, computers):
take or pick a photo → it becomes a coloring page → color it in the app
(marker / paint brush / pencil, tap-to-fill or draw with finger/pen) → or print
it to color with real pencils and markers.

Users: an **11-year-old** ("Big Kid" mode) and her **4-year-old sister**
("Little Kid" mode — can't read, small fingers, needs huge targets and can't
make mistakes she can't undo).

Plain static files, no build step, no frameworks, no network calls, no CDN.
Everything runs in the browser, offline. Open with a static server from this
folder (e.g. `python3 -m http.server 8790 --bind 0.0.0.0`).

## Files and owners (each piece touches ONLY its own files)

| File | Owner | What |
|---|---|---|
| `lineart.js` | converter session | photo → line art + fill regions |
| `coloring.js` | coloring session | the drawing board: brushes, fill, undo, zoom |
| `index.html`, `app.js`, `styles.css`, `manifest.webmanifest`, `sw.js`, `icon.svg` | UI session | screens, kid modes, print, save, autosave |
| `CONTRACT.md`, `test-photos/` | hub (do not edit) | |

Dev/test pages: each session may make its own `dev-<name>.html` to test its piece.
Do NOT commit; do not run `git` at all. The hub integrates.

Load order in `index.html`: `lineart.js`, `coloring.js`, `app.js` (plain `<script>` tags, no modules).

## `lineart.js` → `window.LineArt`

```js
LineArt.loadPhoto(fileOrBlob)        // → Promise<HTMLCanvasElement>
  // Decodes the image (respect EXIF rotation: use an <img> + decode()),
  // downsizes so the long side is ≤ 1000 px. This canvas is THE input for
  // everything below (the app saves it as PNG and reloads it to resume).

LineArt.makeArt(photoCanvas, detail) // → art = { W, H, label: Uint8Array(W*H) }
  // detail: 1 (very simple, big shapes — for the 4-year-old) … 5 (lots of detail).
  // Output long side = 1650 px (8.5×11 in at ~150 dpi), aspect = photo's.
  // label[i] = which colour-region class pixel i is in. MUST be deterministic
  // (seeded RNG) so the same photo+detail always gives the same page.
  // Synchronous; target ≤ ~1.5 s at detail 3 on a phone.

LineArt.traceArt(photoCanvas, strokes) // → art = { W, H, label }  (same shape as makeArt's result)
  // "Trace my own lines": strokes = [{ p: [[x, y], …] }, …], x and y in 0..1 of the photo
  // (left→right, top→bottom), in the order drawn. It smooths the hand wobble, joins every loose
  // end to the nearest other line or the picture edge when it is close (6 % of the long side),
  // and the page is the closed shapes that result — a line that closes nothing disappears, so a
  // fill can never leak. Synchronous, fast (~70 ms), deterministic. [] gives one empty framed page.
  // drawLines(art, thick) and regions(art) work on it exactly as on a makeArt result.

LineArt.drawLines(art, thick)        // → HTMLCanvasElement (W×H)
  // thick: 1 thin, 2 medium, 3 extra-thick. Near-black lines, anti-aliased
  // (alpha), TRANSPARENT everywhere else, plus a frame around the edge.
  // Fast (~200 ms) — the app calls it again when only thickness changes.

LineArt.regions(art)                 // → { id: Int32Array(W*H), box: Int32Array(count*4), count }
  // Every pixel (including pixels under lines) belongs to exactly one
  // fillable region. box[r*4..r*4+3] = minX, minY, maxX, maxY of region r.
  // Regions must match the visible lines exactly (a fill never leaks past
  // a drawn line, and never stops where there is no line).
```

Quality bar: big enough shapes to color with real markers, not too much
detail, but enough that you can tell it's the same picture (eyes, beak,
petals, big shapes). Smooth lines, no speckle, no tiny slivers.

## `coloring.js` → `window.Coloring`

```js
const board = Coloring.create(stageEl, { W, H, linesCanvas, regions })
  // stageEl: an empty element the app has sized (fills the space between bars).
  // The board builds its own canvases inside it: paint layer (white background),
  // live-stroke layer, lines layer on top (lines always stay crisp on top).
  // Handles ALL pointer input on stageEl: finger, mouse, Android stylus/S-Pen
  // (pressure), two-finger pinch zoom + pan, mouse-wheel zoom, palm rejection
  // (while a pen is down, touches are ignored).

board.setMode('fill' | 'draw')      // fill = tap a white space to fill it; draw = finger/pen strokes
board.setTool('marker' | 'paint' | 'pencil' | 'eraser')
  // In draw mode: the brush. In fill mode: the TEXTURE of the fill
  // (marker = flat bold colour with faint streaks, paint = soft painterly
  // blotches, pencil = grainy shading on paper; eraser = back to white).
board.setColor('#rrggbb')
board.setSize(n)                    // 1..100 slider value → brush width (engine picks the px mapping per tool)
board.setStayInLines(bool)          // Little Kid magic: a draw stroke only paints inside
                                    // the region where it started
board.undo(); board.redo(); board.canUndo(); board.canRedo()
board.clear()                       // back to all white (undoable)
board.fitView()                     // reset zoom to fit
board.resize()                      // app calls after the stage changes size / rotation
board.loadPaint(blob)               // → Promise; restore a saved paint layer (PNG)
board.paintBlob()                   // → Promise<Blob> PNG of the paint layer only
board.composite()                   // → canvas W×H: paint + lines (for save/print)
board.on('change', fn)              // after every finished stroke/fill/undo/redo/clear
board.destroy()
```

## App (`index.html` + `app.js` + `styles.css`)

Screens: Home (pick Big Kid / Little Kid, take photo / choose photo, keep
coloring last picture) → Make page (preview, detail + line thickness for Big
Kid, Print it / Color it here) → Color (board + tools + palette, undo/redo,
print, save, home). Print: "blank page to color with real pencils" or "my
colored picture", fit to one page, portrait/landscape automatic. Autosave the
current picture to IndexedDB (photo PNG + detail + thick + paint PNG).
