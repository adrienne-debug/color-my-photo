/* coloring.js — the drawing board for "Color My Photo".
 * window.Coloring.create(stageEl, { W, H, linesCanvas, regions }) → board
 * See CONTRACT.md. Plain script, no modules, no network.
 *
 * How it works
 *  - Three W×H canvases inside a transformed wrapper: paint (white), live stroke, lines (top).
 *  - A stroke is drawn into a hidden MASK canvas with the 'lighten' blend (per-channel max), so
 *    overlapping segments never build up dots:   R = coverage / darkness,  G = darker shade,
 *    B = lighter shade.  Each frame the dirty rect of the mask is "shaded" (per tool, with
 *    textures anchored to canvas coordinates) into the live canvas. On pointer-up the live
 *    canvas is committed onto paint once (marker = multiply, others = normal).
 *  - Fill: pixels of regions.id === r inside the region's bbox are replaced with a texture.
 *  - Undo/redo: bounding-box ImageData patches, capped at ~80 MB.
 */
(function () {
  'use strict';

  var BASE_PX = { marker: 26, paint: 34, pencil: 10, eraser: 40 }; // at slider 50, 1650-px canvas
  var MEM_CAP = 80 * 1024 * 1024;
  var TILE = 512, TM = 511, TSH = 9;
  var PEN_GRACE_MS = 500;   // touches ignored this long after the pen was last seen
  var TAP_SLOP = 10;        // screen px before a fill-mode tap turns into a pan
  var MAX_ZOOM = 8;         // × fit

  // ---------- shared textures (canvas-anchored, periodic 512×512 tiles) ----------
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // periodic value noise, smooth interpolation, added into out[] with amplitude amp
  function addNoise(out, cellX, cellY, amp, rnd) {
    var nx = TILE / cellX, ny = TILE / cellY, lat = new Float32Array(nx * ny), i, x, y;
    for (i = 0; i < lat.length; i++) lat[i] = rnd() * 2 - 1;
    var fxs = new Float32Array(TILE), ix0 = new Int32Array(TILE), ix1 = new Int32Array(TILE);
    for (x = 0; x < TILE; x++) {
      var gx = x / cellX, ix = Math.floor(gx), f = gx - ix;
      fxs[x] = f * f * (3 - 2 * f); ix0[x] = ix % nx; ix1[x] = (ix + 1) % nx;
    }
    for (y = 0; y < TILE; y++) {
      var gy = y / cellY, iy = Math.floor(gy), fy = gy - iy;
      fy = fy * fy * (3 - 2 * fy);
      var r0 = (iy % ny) * nx, r1 = ((iy + 1) % ny) * nx, row = y * TILE;
      for (x = 0; x < TILE; x++) {
        var a = lat[r0 + ix0[x]], b = lat[r0 + ix1[x]], c = lat[r1 + ix0[x]], d = lat[r1 + ix1[x]];
        var fx = fxs[x], top = a + (b - a) * fx, bot = c + (d - c) * fx;
        out[row + x] += (top + (bot - top) * fy) * amp;
      }
    }
  }
  var tiles = null;
  function getTiles() {
    if (tiles) return tiles;
    var rnd = mulberry32(20261126), N = TILE * TILE, i;
    // paper grain for pencil: 0..255, mean ~0.58
    var g = new Float32Array(N);
    addNoise(g, 2, 2, 0.30, rnd);
    addNoise(g, 4, 4, 0.45, rnd);
    addNoise(g, 8, 8, 0.20, rnd);
    addNoise(g, 16, 2, 0.18, rnd);   // faint horizontal paper fibres
    addNoise(g, 32, 32, 0.12, rnd);
    var grain = new Uint8Array(N);
    for (i = 0; i < N; i++) {
      var v = 0.58 + g[i] * 0.62 + (rnd() - 0.5) * 0.1;
      grain[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
    }
    // soft painterly blotches + brush streaks: -1..1
    var blotch = new Float32Array(N);
    addNoise(blotch, 128, 128, 0.50, rnd);
    addNoise(blotch, 64, 64, 0.30, rnd);
    addNoise(blotch, 32, 32, 0.12, rnd);
    addNoise(blotch, 128, 8, 0.28, rnd);  // long horizontal brush streaks
    addNoise(blotch, 32, 4, 0.10, rnd);
    for (i = 0; i < N; i++) blotch[i] = blotch[i] < -1 ? -1 : blotch[i] > 1 ? 1 : blotch[i];
    // marker band shades / fine streaks
    var band = new Float32Array(16), fine = new Float32Array(256);
    for (i = 0; i < 16; i++) band[i] = rnd() * 2 - 1;
    for (i = 0; i < 256; i++) fine[i] = rnd() * 2 - 1;
    var smooth = new Float32Array(N);   // low-frequency wobble for marker band seams
    addNoise(smooth, 256, 256, 0.6, rnd);
    addNoise(smooth, 128, 128, 0.4, rnd);
    tiles = { grain: grain, blotch: blotch, smooth: smooth, band: band, fine: fine };
    return tiles;
  }

  // pencil alpha from paper grain g (0..1) and darkness d (0..1): light pressure only catches the
  // tops of the grain, hard pressure fills the pits in.
  function pencilA(g, d) {
    var a = g * 1.6 - (1 - d) * 0.95 + 0.05;
    if (a < 0) a = 0; else if (a > 1) a = 1;
    a *= 0.45 + 0.55 * d;
    var floor = 0.1 * d;     // pits catch a little colour each pass, so re-shading fills them in
    return a < floor ? floor : a;
  }

  function parseColor(c) {
    c = String(c || '#000').trim();
    var m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
    if (!m) return [0, 0, 0];
    var h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function mkCanvas(W, H, cls) {
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    if (cls) c.className = cls;
    c.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px;pointer-events:none;';
    return c;
  }

  // ---------- the board ----------
  function create(stageEl, opts) {
    opts = opts || {};
    var W = opts.W | 0, H = opts.H | 0;
    if (!stageEl || !W || !H) throw new Error('Coloring.create: need stageEl, W and H');
    var regions = opts.regions || null;
    var rid = regions ? regions.id : null, rbox = regions ? regions.box : null;
    var scaleK = Math.max(W, H) / 1650;

    // --- DOM ---
    var cs = window.getComputedStyle(stageEl);
    if (cs.position === 'static') stageEl.style.position = 'relative';
    stageEl.style.overflow = 'hidden';
    stageEl.style.touchAction = 'none';
    stageEl.style.userSelect = 'none';
    stageEl.style.webkitUserSelect = 'none';
    stageEl.style.webkitTouchCallout = 'none';
    stageEl.style.webkitTapHighlightColor = 'transparent';

    var view = document.createElement('div');
    view.className = 'coloring-view';
    view.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px;' +
      'transform-origin:0 0;isolation:isolate;background:#fff;will-change:transform;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.18);pointer-events:none;';
    var paint = mkCanvas(W, H, 'coloring-paint');
    var live = mkCanvas(W, H, 'coloring-live');
    var lines = mkCanvas(W, H, 'coloring-lines');
    var mask = document.createElement('canvas'); mask.width = W; mask.height = H;
    view.appendChild(paint); view.appendChild(live); view.appendChild(lines);
    stageEl.appendChild(view);

    var pctx = paint.getContext('2d', { willReadFrequently: true });
    var lctx = live.getContext('2d');
    var lnctx = lines.getContext('2d');
    var mctx = mask.getContext('2d', { willReadFrequently: true });
    pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, W, H);
    mctx.fillStyle = '#000'; mctx.fillRect(0, 0, W, H);
    mctx.lineCap = 'round'; mctx.lineJoin = 'round';
    if (opts.linesCanvas) lnctx.drawImage(opts.linesCanvas, 0, 0, W, H);

    // --- state ---
    var mode = 'draw', tool = 'marker', rgb = [230, 40, 40], size = 50, stayIn = false;
    var listeners = { change: [] };
    var undoStack = [], redoStack = [], mem = 0;
    var vs = 1, vtx = 0, vty = 0, fitS = 1, viewTouched = false;
    var ptrs = new Map(), ignored = new Set(), gesture = null;
    var penDown = false, lastPen = -1e9;
    var stroke = null, raf = 0, destroyed = false;

    function emit(name) {
      var l = listeners[name]; if (!l) return;
      l.slice().forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
    }
    function sizePx(t) {
      return Math.max(1.5, BASE_PX[t] * Math.pow(2, (size - 50) / 25) * scaleK);
    }

    // ---------- view (zoom / pan) ----------
    function stageSize() { return { w: stageEl.clientWidth, h: stageEl.clientHeight }; }
    function computeFit() {
      var s = stageSize();
      if (s.w > 0 && s.h > 0) fitS = Math.max(0.01, Math.min((s.w - 12) / W, (s.h - 12) / H));
    }
    function applyView() {
      view.style.transform = 'translate(' + vtx + 'px,' + vty + 'px) scale(' + vs + ')';
    }
    function clampView() {
      var s = stageSize();
      vs = clamp(vs, fitS, fitS * MAX_ZOOM);
      var cw = W * vs, ch = H * vs;
      vtx = cw <= s.w ? (s.w - cw) / 2 : clamp(vtx, s.w - cw, 0);
      vty = ch <= s.h ? (s.h - ch) / 2 : clamp(vty, s.h - ch, 0);
    }
    function fitView() {
      computeFit(); vs = fitS; clampView(); applyView();
    }
    function zoomAt(sx, sy, ns) {
      var cx = (sx - vtx) / vs, cy = (sy - vty) / vs;
      vs = clamp(ns, fitS, fitS * MAX_ZOOM);
      vtx = sx - cx * vs; vty = sy - cy * vs;
      clampView(); applyView();
    }
    function isZoomed() { return vs > fitS * 1.01; }
    function resize() {
      var atFit = vs <= fitS * 1.001;
      computeFit();
      if (atFit) vs = fitS;
      clampView(); applyView();
    }

    // ---------- undo ----------
    function pushUndo(x, y, img) {
      redoStack.forEach(function (e) { mem -= e.img.data.length; });
      redoStack = [];
      undoStack.push({ x: x, y: y, img: img });
      mem += img.data.length;
      while (mem > MEM_CAP && undoStack.length > 1) mem -= undoStack.shift().img.data.length;
    }
    function swapPatch(from, to) {
      var e = from.pop(); if (!e) return false;
      var cur = pctx.getImageData(e.x, e.y, e.img.width, e.img.height);
      pctx.putImageData(e.img, e.x, e.y);
      mem += cur.data.length - e.img.data.length;
      to.push({ x: e.x, y: e.y, img: cur });
      return true;
    }

    // ---------- coordinates ----------
    function toCanvas(cx, cy, r) {
      return { x: (cx - r.left) * (W / r.width), y: (cy - r.top) * (H / r.height) };
    }
    function regionAt(x, y) {
      if (!rid) return -1;
      x = clamp(Math.floor(x), 0, W - 1); y = clamp(Math.floor(y), 0, H - 1);
      return rid[y * W + x];
    }

    // ---------- strokes ----------
    function makeBristles() {
      // thin bristle lines in slightly varied shades over the solid body; they wobble a little
      // along the stroke so they never look like ruled stripes. The two outer ones sit on the
      // edge with less paint → a slightly ragged dry-brush edge.
      var r = Math.random, n = 13, out = [];
      for (var i = 0; i < n; i++) {
        var dark = r() < 0.55, edge = i === 0 || i === n - 1;
        out.push({
          off: edge ? (i ? 0.47 : -0.47) : ((i + 0.5) / n - 0.5) * 0.84 + (r() - 0.5) * 0.05,
          w: edge ? 0.07 : 0.03 + r() * 0.08,
          R: edge ? 215 : 245,
          G: dark ? (35 + r() * 110) | 0 : 0,
          B: dark ? 0 : (25 + r() * 90) | 0,
          wob: 0.012 + r() * 0.03, ph: r() * 6.28, fq: 0.5 + r() * 1.2
        });
      }
      return out;
    }
    function startStroke(id, ptype, cx, cy, p) {
      var r = paint.getBoundingClientRect();
      var c = toCanvas(cx, cy, r);
      stroke = {
        id: id, ptype: ptype, tool: tool, rgb: rgb.slice(), w: sizePx(tool), r: r,
        pts: [], ps: p, len: 0,
        region: (stayIn && rid) ? regionAt(c.x, c.y) : -1,
        bristles: tool === 'paint' ? makeBristles() : null,
        rect: null, dirty: []
      };
      live.style.mixBlendMode = tool === 'marker' ? 'multiply' : 'normal';
      addPoint(c.x, c.y, p);
      gesture = { kind: 'stroke', id: id };
    }
    function grow(st, x0, y0, x1, y1) {
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
      if (x1 <= x0 || y1 <= y0) return;
      var R = st.rect;
      if (!R) st.rect = { x0: x0, y0: y0, x1: x1, y1: y1 };
      else { R.x0 = Math.min(R.x0, x0); R.y0 = Math.min(R.y0, y0); R.x1 = Math.max(R.x1, x1); R.y1 = Math.max(R.y1, y1); }
      st.dirty.push({ x0: x0, y0: y0, x1: x1, y1: y1 });
    }
    function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    function widthFor(st, p, len) {
      if (st.tool === 'paint') {
        var taper = Math.min(1, 0.55 + 0.45 * len / (st.w * 0.6));
        return st.w * (0.45 + 1.1 * p) * taper;
      }
      if (st.tool === 'pencil') return st.w * (0.55 + 0.9 * p);
      return st.w;
    }
    function addPoint(x, y, p) {
      var st = stroke, pts = st.pts;
      st.ps = pts.length ? st.ps + (p - st.ps) * 0.3 : p;
      if (pts.length) {
        var l = pts[pts.length - 1], d = Math.hypot(x - l.x, y - l.y);
        if (d < 1) return;
        st.len += d;
      }
      pts.push({ x: x, y: y, p: st.ps, len: st.len });
      var n = pts.length;
      if (n === 2) seg(st, pts[0], null, mid(pts[0], pts[1]), pts[0]);
      else if (n > 2) seg(st, mid(pts[n - 3], pts[n - 2]), pts[n - 2], mid(pts[n - 2], pts[n - 1]), pts[n - 2]);
    }
    function finishPoints(st) {
      var pts = st.pts, n = pts.length;
      if (!n) return;
      if (n === 1) dot(st, pts[0]);
      else seg(st, n === 2 ? mid(pts[0], pts[1]) : mid(pts[n - 2], pts[n - 1]), null, pts[n - 1], pts[n - 1]);
    }
    function maskPath(a, c, b, ox, oy) {
      mctx.beginPath();
      mctx.moveTo(a.x + ox, a.y + oy);
      if (c) mctx.quadraticCurveTo(c.x + ox, c.y + oy, b.x + ox, b.y + oy);
      else mctx.lineTo(b.x + ox, b.y + oy);
    }
    function strokeLine(style, lw, a, c, b, ox, oy) {
      mctx.strokeStyle = style; mctx.lineWidth = lw;
      maskPath(a, c, b, ox, oy); mctx.stroke();
    }
    function bodyStyle(st, p) {
      if (st.tool === 'pencil') return 'rgb(' + Math.round(clamp(0.35 + 0.9 * p, 0, 1) * 255) + ',0,0)';
      if (st.tool === 'paint') return 'rgb(245,0,0)';
      return 'rgb(255,0,0)';
    }
    function seg(st, a, c, b, pp) {
      var w = widthFor(st, pp.p, pp.len);
      mctx.globalCompositeOperation = 'lighten';
      strokeLine(bodyStyle(st, pp.p), w, a, c, b, 0, 0);
      var dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1, nx = -dy / L, ny = dx / L, i, o;
      if (st.tool === 'marker') {
        var ew = Math.max(1, w * 0.07);
        for (i = -1; i <= 1; i += 2) {
          o = i * w * 0.43; strokeLine('rgb(255,70,0)', ew, a, c, b, nx * o, ny * o);
          o = i * w * 0.17; strokeLine('rgb(255,28,0)', Math.max(0.8, w * 0.04), a, c, b, nx * o, ny * o);
        }
      } else if (st.tool === 'paint') {
        var br = st.bristles;
        for (i = 0; i < br.length; i++) {
          var bb = br[i];
          o = (bb.off + bb.wob * Math.sin(bb.ph + pp.len / (st.w * bb.fq))) * w;
          strokeLine('rgb(' + bb.R + ',' + bb.G + ',' + bb.B + ')', Math.max(0.8, bb.w * w), a, c, b, nx * o, ny * o);
        }
      }
      var hw = w / 2 + 2;
      var minx = Math.min(a.x, b.x, c ? c.x : a.x), maxx = Math.max(a.x, b.x, c ? c.x : a.x);
      var miny = Math.min(a.y, b.y, c ? c.y : a.y), maxy = Math.max(a.y, b.y, c ? c.y : a.y);
      grow(st, minx - hw, miny - hw, maxx + hw, maxy + hw);
    }
    function dot(st, pt) {
      var w = widthFor(st, pt.p, st.tool === 'paint' ? st.w : 0);
      mctx.globalCompositeOperation = 'lighten';
      mctx.fillStyle = bodyStyle(st, pt.p);
      mctx.beginPath(); mctx.arc(pt.x, pt.y, w / 2, 0, Math.PI * 2); mctx.fill();
      var hw = w / 2 + 2;
      grow(st, pt.x - hw, pt.y - hw, pt.x + hw, pt.y + hw);
    }

    // mask rect → live rect (per-tool look, textures anchored to canvas coords)
    function shade(st, R) {
      var x0 = R.x0, y0 = R.y0, w = R.x1 - x0, h = R.y1 - y0;
      if (w <= 0 || h <= 0) return;
      var m = mctx.getImageData(x0, y0, w, h).data;
      var out = lctx.createImageData(w, h), o = out.data;
      var T = getTiles(), grain = T.grain, blotch = T.blotch;
      var cr = st.rgb[0], cg = st.rgb[1], cb = st.rgb[2];
      var sil = st.region >= 0 && rid, reg = st.region, t = st.tool;
      for (var j = 0; j < h; j++) {
        var gy = y0 + j, gi = gy * W + x0, trow = (gy & TM) << TSH, k = j * w * 4;
        for (var i = 0; i < w; i++, gi++, k += 4) {
          var R0 = m[k];
          if (!R0) continue;
          if (sil && rid[gi] !== reg) continue;
          var ti = trow | ((x0 + i) & TM), a, s, r, g, b;
          if (t === 'marker') {
            s = 1 - 0.32 * (m[k + 1] / 255);
            r = cr * s; g = cg * s; b = cb * s;
            a = 0.8 * R0 / 255;
          } else if (t === 'paint') {
            s = blotch[ti] * 0.07 + (m[k + 1] / 255) * 0.3 - (m[k + 2] / 255) * 0.38;
            if (s >= 0) { r = cr * (1 - s); g = cg * (1 - s); b = cb * (1 - s); }
            else { s = -s; r = cr + (255 - cr) * s; g = cg + (255 - cg) * s; b = cb + (255 - cb) * s; }
            a = Math.min(1, R0 / 245) * 0.97;
          } else if (t === 'pencil') {
            a = pencilA(grain[ti] / 255, R0 / 255);
            if (!a) continue;
            r = cr; g = cg; b = cb;
          } else {
            r = g = b = 255; a = R0 / 255;
          }
          o[k] = r; o[k + 1] = g; o[k + 2] = b; o[k + 3] = a * 255 + 0.5;
        }
      }
      lctx.putImageData(out, x0, y0);
    }
    function flushDirty() {
      var st = stroke; if (!st || !st.dirty.length) return;
      var d = st.dirty; st.dirty = [];
      if (d.length > 6) {
        var u = { x0: W, y0: H, x1: 0, y1: 0 };
        d.forEach(function (r) { u.x0 = Math.min(u.x0, r.x0); u.y0 = Math.min(u.y0, r.y0); u.x1 = Math.max(u.x1, r.x1); u.y1 = Math.max(u.y1, r.y1); });
        d = [u];
      }
      for (var i = 0; i < d.length; i++) shade(st, d[i]);
    }
    function schedule() {
      if (raf || destroyed) return;
      raf = requestAnimationFrame(function () { raf = 0; flushDirty(); });
    }
    function clearStrokeLayers(st) {
      var R = st.rect; if (!R) return;
      lctx.clearRect(R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0);
      mctx.globalCompositeOperation = 'source-over';
      mctx.fillStyle = '#000';
      mctx.fillRect(R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0);
    }
    function endStroke() {
      var st = stroke; if (!st) return;
      finishPoints(st);
      flushDirty();
      var R = st.rect;
      if (R) {
        var w = R.x1 - R.x0, h = R.y1 - R.y0;
        var before = pctx.getImageData(R.x0, R.y0, w, h);
        pctx.save();
        pctx.globalCompositeOperation = st.tool === 'marker' ? 'multiply' : 'source-over';
        pctx.drawImage(live, R.x0, R.y0, w, h, R.x0, R.y0, w, h);
        pctx.restore();
        clearStrokeLayers(st);
        pushUndo(R.x0, R.y0, before);
      }
      stroke = null;
      if (R) emit('change');
    }
    function cancelStroke() {
      var st = stroke; if (!st) return;
      st.dirty = [];
      clearStrokeLayers(st);
      stroke = null;
    }

    // ---------- fill ----------
    function fillAt(x, y) {
      if (!rid || !rbox) return false;
      x = Math.floor(x); y = Math.floor(y);
      if (x < 0 || y < 0 || x >= W || y >= H) return false;
      var r = rid[y * W + x];
      var bx0 = rbox[r * 4], by0 = rbox[r * 4 + 1], bx1 = rbox[r * 4 + 2], by1 = rbox[r * 4 + 3];
      var w = bx1 - bx0 + 1, h = by1 - by0 + 1;
      if (w <= 0 || h <= 0) return false;
      var img = pctx.getImageData(bx0, by0, w, h);
      var before = new ImageData(new Uint8ClampedArray(img.data), w, h);
      var d = img.data, T = getTiles(), grain = T.grain, blotch = T.blotch, smooth = T.smooth, band = T.band, fine = T.fine;
      var t = tool, cr = rgb[0], cg = rgb[1], cb = rgb[2];
      var fr = 1 - cr / 255, fg = 1 - cg / 255, fb = 1 - cb / 255;
      var HATCH = [0, 0.38, 0.88, 1, 0.62, 0.12, 0];
      for (var j = 0; j < h; j++) {
        var gy = by0 + j, gi = gy * W + bx0, trow = (gy & TM) << TSH, k = j * w * 4;
        for (var i = 0; i < w; i++, gi++, k += 4) {
          if (rid[gi] !== r) continue;
          var gx = bx0 + i, ti = trow | (gx & TM), R, G, B, a, s;
          if (t === 'marker') {
            // back-and-forth marker bands along a diagonal: slight per-band shade, faint streaks,
            // and darker overlaps where two passes meet (multiply → colour applied twice)
            var u = gx + gy + smooth[ti] * 12, bi = Math.floor(u / 34), tb = u - bi * 34;
            a = 0.8 + band[bi & 15] * 0.03 + fine[((u | 0) >> 1) & 255] * 0.02 + blotch[ti] * 0.025;
            var fR = 1 - a * fr, fG = 1 - a * fg, fB = 1 - a * fb;
            if (tb < 8) {        // soft overlap seam: partway between one and two passes
              var ov = 0.3 * (1 - Math.abs(tb - 4) / 4);
              fR *= 1 - ov * (1 - fR); fG *= 1 - ov * (1 - fG); fB *= 1 - ov * (1 - fB);
            }
            R = 255 * fR; G = 255 * fG; B = 255 * fB;
          } else if (t === 'paint') {
            s = blotch[ti] * 0.13;
            if (s >= 0) { R = cr * (1 - s); G = cg * (1 - s); B = cb * (1 - s); }
            else { s = -s * 0.9; R = cr + (255 - cr) * s; G = cg + (255 - cg) * s; B = cb + (255 - cb) * s; }
          } else if (t === 'pencil') {
            var hu = ((gx - gy) % 7 + 7) % 7;
            var dd = 0.66 + 0.16 * HATCH[hu] + 0.1 * blotch[ti];
            a = pencilA(grain[ti] / 255, dd);
            R = 255 - a * 255 * fr; G = 255 - a * 255 * fg; B = 255 - a * 255 * fb;
          } else {
            R = G = B = 255;
          }
          d[k] = R; d[k + 1] = G; d[k + 2] = B; d[k + 3] = 255;
        }
      }
      pctx.putImageData(img, bx0, by0);
      pushUndo(bx0, by0, before);
      emit('change');
      return true;
    }

    // ---------- pointer input ----------
    function stagePt(e) {
      var r = stageEl.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }
    function pressureOf(e) {
      if (e.pointerType === 'pen') {
        var p = e.pressure;
        return (p > 0) ? clamp(p, 0.05, 1) : 0.5;
      }
      return 0.5;
    }
    function abortGesture() {
      if (gesture && gesture.kind === 'stroke') cancelStroke();
      gesture = null;
    }
    function startPinch() {
      var ids = Array.from(ptrs.keys()).slice(0, 2);
      var a = ptrs.get(ids[0]), b = ptrs.get(ids[1]);
      var sr = stageEl.getBoundingClientRect();
      var mx = (a.x + b.x) / 2 - sr.left, my = (a.y + b.y) / 2 - sr.top;
      gesture = {
        kind: 'pinch', a: ids[0], b: ids[1], sr: sr,
        d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), s0: vs,
        cx: (mx - vtx) / vs, cy: (my - vty) / vs
      };
    }
    function onDown(e) {
      if (destroyed) return;
      var id = e.pointerId, type = e.pointerType, t = now();
      if (type === 'pen') {
        lastPen = t; penDown = true;
        // a palm that landed before the pen: drop its stroke / gesture
        ptrs.forEach(function (p, pid) { if (p.type === 'touch') { ignored.add(pid); ptrs.delete(pid); } });
        if (gesture && (gesture.ptype === 'touch' || (gesture.kind === 'pinch'))) abortGesture();
      } else if (type === 'touch' && (penDown || t - lastPen < PEN_GRACE_MS)) {
        ignored.add(id); return;
      }
      if (e.cancelable) e.preventDefault();
      try { stageEl.setPointerCapture(id); } catch (err) { /* synthetic events */ }
      ptrs.set(id, { x: e.clientX, y: e.clientY, type: type, sx: e.clientX, sy: e.clientY });

      if (type === 'mouse' && e.button !== 0) {
        if (!gesture) gesture = { kind: 'pan', id: id, ptype: type, lx: e.clientX, ly: e.clientY };
        return;
      }
      if (ptrs.size === 1) {
        if (mode === 'draw') { startStroke(id, type, e.clientX, e.clientY, pressureOf(e)); gesture.ptype = type; }
        else {
          var r = paint.getBoundingClientRect();
          gesture = { kind: 'tap', id: id, ptype: type, sx: e.clientX, sy: e.clientY, c: toCanvas(e.clientX, e.clientY, r), lx: e.clientX, ly: e.clientY };
        }
      } else if (ptrs.size === 2 && type !== 'pen' && !(gesture && gesture.ptype === 'pen')) {
        abortGesture();
        startPinch();
      }
    }
    function onMove(e) {
      if (destroyed) return;
      var id = e.pointerId;
      if (e.pointerType === 'pen') lastPen = now();
      if (ignored.has(id)) return;
      var p = ptrs.get(id);
      if (!p) return;              // hover (pen/mouse not pressed) never draws
      p.x = e.clientX; p.y = e.clientY;
      var g = gesture; if (!g) return;
      if (e.cancelable) e.preventDefault();
      if (g.kind === 'stroke') {
        if (id !== g.id || !stroke) return;
        var list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
        if (!list.length) list = [e];
        for (var i = 0; i < list.length; i++) {
          var ce = list[i], c = toCanvas(ce.clientX, ce.clientY, stroke.r);
          addPoint(c.x, c.y, stroke.ptype === 'pen' ? pressureOf(ce) : 0.5);
        }
        schedule();
      } else if (g.kind === 'tap') {
        if (id !== g.id) return;
        if (isZoomed() && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > TAP_SLOP) {
          gesture = { kind: 'pan', id: id, ptype: g.ptype, lx: g.sx, ly: g.sy };
          onMove(e);
        }
      } else if (g.kind === 'pan') {
        if (id !== g.id) return;
        vtx += e.clientX - g.lx; vty += e.clientY - g.ly;
        g.lx = e.clientX; g.ly = e.clientY;
        clampView(); applyView();
      } else if (g.kind === 'pinch') {
        if (id !== g.a && id !== g.b) return;
        var a = ptrs.get(g.a), b = ptrs.get(g.b);
        if (!a || !b) return;
        var mx = (a.x + b.x) / 2 - g.sr.left, my = (a.y + b.y) / 2 - g.sr.top;
        var d = Math.hypot(a.x - b.x, a.y - b.y);
        vs = clamp(g.s0 * d / g.d0, fitS, fitS * MAX_ZOOM);
        vtx = mx - g.cx * vs; vty = my - g.cy * vs;
        clampView(); applyView();
        viewTouched = true;
      }
    }
    function onUp(e) {
      var id = e.pointerId, cancel = e.type === 'pointercancel';
      if (e.pointerType === 'pen') { penDown = false; lastPen = now(); }
      if (ignored.has(id)) { ignored.delete(id); return; }
      var p = ptrs.get(id);
      if (!p) return;
      ptrs.delete(id);
      var g = gesture;
      if (g) {
        if (g.kind === 'stroke' && id === g.id) {
          if (cancel && g.ptype === 'touch') cancelStroke(); else endStroke();
          gesture = null;
        } else if (g.kind === 'tap' && id === g.id) {
          gesture = null;
          if (!cancel) fillAt(g.c.x, g.c.y);
        } else if (g.kind === 'pan' && id === g.id) {
          gesture = null;
        } else if (g.kind === 'pinch' && (id === g.a || id === g.b)) {
          var other = id === g.a ? g.b : g.a, op = ptrs.get(other);
          gesture = op ? { kind: 'pan', id: other, ptype: 'touch', lx: op.x, ly: op.y } : null;
        }
      }
      if (!ptrs.size) gesture = null;
    }
    function onWheel(e) {
      if (destroyed) return;
      e.preventDefault();
      var sp = stagePt(e);
      var dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      var k = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0025));
      zoomAt(sp.x, sp.y, vs * k);
    }
    function prevent(e) { e.preventDefault(); }

    stageEl.addEventListener('pointerdown', onDown);
    stageEl.addEventListener('pointermove', onMove);
    stageEl.addEventListener('pointerup', onUp);
    stageEl.addEventListener('pointercancel', onUp);
    stageEl.addEventListener('lostpointercapture', onUp);
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    stageEl.addEventListener('contextmenu', prevent);
    stageEl.addEventListener('gesturestart', prevent);
    stageEl.addEventListener('gesturechange', prevent);
    stageEl.addEventListener('touchstart', prevent, { passive: false });
    stageEl.addEventListener('dragstart', prevent);

    var ro = null;
    if (window.ResizeObserver) { ro = new ResizeObserver(function () { if (!destroyed) resize(); }); ro.observe(stageEl); }
    fitView();

    // ---------- public API ----------
    var board = {
      setMode: function (m) { if (m === 'fill' || m === 'draw') { if (mode !== m) abortGesture(); mode = m; } },
      setTool: function (t) { if (BASE_PX[t]) tool = t; },
      setColor: function (c) { rgb = parseColor(c); },
      setSize: function (n) { size = clamp(+n || 50, 1, 100); },
      setStayInLines: function (b) { stayIn = !!b; },
      undo: function () { abortGesture(); if (swapPatch(undoStack, redoStack)) emit('change'); },
      redo: function () { abortGesture(); if (swapPatch(redoStack, undoStack)) emit('change'); },
      canUndo: function () { return undoStack.length > 0; },
      canRedo: function () { return redoStack.length > 0; },
      clear: function () {
        abortGesture();
        var before = pctx.getImageData(0, 0, W, H);
        pctx.save(); pctx.globalCompositeOperation = 'source-over';
        pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, W, H); pctx.restore();
        pushUndo(0, 0, before);
        emit('change');
      },
      fitView: fitView,
      resize: resize,
      loadPaint: function (blob) {
        return new Promise(function (resolve, reject) {
          var url = URL.createObjectURL(blob), img = new Image();
          img.onload = function () {
            URL.revokeObjectURL(url);
            abortGesture();
            pctx.save(); pctx.globalCompositeOperation = 'source-over';
            pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, W, H);
            pctx.drawImage(img, 0, 0, W, H); pctx.restore();
            undoStack = []; redoStack = []; mem = 0;
            resolve();
          };
          img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('loadPaint: bad image')); };
          img.src = url;
        });
      },
      paintBlob: function () {
        return new Promise(function (resolve) { paint.toBlob(resolve, 'image/png'); });
      },
      composite: function () {
        var c = document.createElement('canvas'); c.width = W; c.height = H;
        var x = c.getContext('2d');
        x.drawImage(paint, 0, 0); x.drawImage(lines, 0, 0);
        return c;
      },
      on: function (name, fn) {
        (listeners[name] = listeners[name] || []).push(fn);
        return function () { var l = listeners[name], i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
      },
      destroy: function () {
        if (destroyed) return;
        destroyed = true;
        if (raf) cancelAnimationFrame(raf);
        if (ro) ro.disconnect();
        stageEl.removeEventListener('pointerdown', onDown);
        stageEl.removeEventListener('pointermove', onMove);
        stageEl.removeEventListener('pointerup', onUp);
        stageEl.removeEventListener('pointercancel', onUp);
        stageEl.removeEventListener('lostpointercapture', onUp);
        stageEl.removeEventListener('wheel', onWheel);
        stageEl.removeEventListener('contextmenu', prevent);
        stageEl.removeEventListener('gesturestart', prevent);
        stageEl.removeEventListener('gesturechange', prevent);
        stageEl.removeEventListener('touchstart', prevent);
        stageEl.removeEventListener('dragstart', prevent);
        if (view.parentNode) view.parentNode.removeChild(view);
        undoStack = []; redoStack = []; listeners = {};
        paint.width = live.width = lines.width = mask.width = 0;
      },
      // extras (not in the contract; handy for tests / debugging)
      _debug: function () {
        return { scale: vs, fit: fitS, tx: vtx, ty: vty, mem: mem, undo: undoStack.length, redo: redoStack.length, mode: mode, tool: tool, size: size, px: sizePx(tool), stroking: !!stroke };
      }
    };
    return board;
  }

  window.Coloring = { create: create };
})();
