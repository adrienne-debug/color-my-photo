/* lineart.js — photo → coloring-page line art + fill regions.
 * window.LineArt = { loadPhoto, makeArt, drawLines, regions }   (see CONTRACT.md)
 *
 * Pipeline (makeArt):
 *   1. area-resample the photo to a small work size (grows with detail), convert to CIE Lab
 *   2. smoothing: bilateral (edge-preserving) everywhere, plus a strong blur wherever the picture
 *      is busy texture (seed heads, feathers, grass; zebra stripes at low detail). Texture is
 *      measured as oscillation: total variation ÷ range in a window sized to the detail level.
 *   3. SLIC superpixels (deterministic grid init — no randomness at all)
 *   4. region-adjacency-graph merging. Distance = mean-colour difference, discounted when the
 *      shared border is soft (gradients: sky stays one piece) or both sides are texture, raised
 *      a little for crisp edges between similar colours (petal creases).
 *        phase 1: merge everything that is "obviously the same colour"
 *        phase 2: merge cheapest pairs (distance × size^0.35) until the region budget for this
 *                 detail level is met and no region is below the minimum area (small but very
 *                 distinctive regions — pupils — may stay; edge-blend bands may not)
 *        phase 3: merge regions that are too thin to colour
 *   5. per-region morphological opening (thin tails/halos go whole to the most similar
 *      neighbour), Gaussian-majority smoothing passes (≈ curvature flow), absorb crumbs
 *   6. upscale to 1650 px long side by bilinear-sampling 5×5-smoothed region indicators
 *      (smooth curves, not staircases), absorb crumbs again
 *   7. greedy graph-colour the regions into a Uint8 label map (adjacent regions differ, 8-way,
 *      so the 4-connected components of `label` are exactly the regions)
 * drawLines: exact Euclidean distance to the nearest label change → anti-aliased lines of an
 *   exact width, plus a frame.  regions: 4-connected components of `label`.
 * Everything is synchronous, deterministic, offline, no dependencies.
 */
(function () {
  'use strict';

  var OUT_LONG = 1650;          // output long side (8.5×11 in at ~150 dpi)
  var MAX_PHOTO = 1000;         // loadPhoto long-side cap
  var LINE_RGB = [24, 24, 28];  // near-black
  var LINE_WIDTH = [0, 3, 5, 9];// thin / medium / extra-thick, px at 1650

  // Per detail level 1..5 (index 0..4).
  var P = {
    S:        [200, 250, 300, 360, 430],       // work-image long side (px)
    nSP:      [800, 1100, 1400, 2000, 2800],    // SLIC superpixels
    target:   [10, 20, 34, 56, 90],            // max regions after merging
    minArea:  [0.012, 0.0055, 0.0028, 0.0015, 0.0008], // min region area, fraction of image
    dSame:    [10, 8, 6.5, 5.5, 4.5],          // ΔE below which neighbours always merge
    minThick: [26, 17, 12, 9, 7],              // min inscribed radius at 1650 px
    smooth:   [3, 3, 3, 3, 3],                 // outline-smoothing passes at work res
    smoothSigma: [2.6, 2.2, 1.9, 1.6, 1.4],    // smoothing kernel σ (px at a 300-px work image)
    texK:     [13, 12, 11, 11, 11]             // texture window (work px): detail finer than this is texture
  };

  // ───────────────────────── loadPhoto ─────────────────────────
  function loadPhoto(fileOrBlob) {
    return new Promise(function (resolve, reject) {
      var url;
      try { url = URL.createObjectURL(fileOrBlob); } catch (e) { reject(e); return; }
      var img = new Image();
      img.decoding = 'async';
      var done = function () { try { URL.revokeObjectURL(url); } catch (e) {} };
      img.src = url;
      var decoded = img.decode ? img.decode() : new Promise(function (res, rej) {
        img.onload = res; img.onerror = function () { rej(new Error('Could not read that picture')); };
      });
      decoded.then(function () {
        var w0 = img.naturalWidth, h0 = img.naturalHeight;
        if (!w0 || !h0) throw new Error('Could not read that picture');
        var sc = Math.min(1, MAX_PHOTO / Math.max(w0, h0));
        var w = Math.max(1, Math.round(w0 * sc)), h = Math.max(1, Math.round(h0 * sc));
        // Halve in steps first so big phone photos downscale cleanly.
        var cur = img, cw = w0, ch = h0;
        while (cw / 2 >= w * 1.5 && ch / 2 >= h * 1.5) {
          var nw = Math.round(cw / 2), nh = Math.round(ch / 2);
          var tmp = document.createElement('canvas');
          tmp.width = nw; tmp.height = nh;
          var tc = tmp.getContext('2d');
          tc.imageSmoothingEnabled = true; tc.imageSmoothingQuality = 'high';
          tc.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
          cur = tmp; cw = nw; ch = nh;
        }
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h);  // transparent PNGs → white
        ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cur, 0, 0, cw, ch, 0, 0, w, h);
        done();
        resolve(c);
      }).catch(function (e) { done(); reject(e instanceof Error ? e : new Error('Could not read that picture')); });
    });
  }

  // ───────────────────────── resampling ─────────────────────────
  // 1-D weights: area coverage when shrinking, linear when enlarging.
  function weights1D(srcN, dstN) {
    var start = new Int32Array(dstN), len = new Int32Array(dstN), idx = [], wt = [];
    var scale = srcN / dstN, pos = 0;
    for (var d = 0; d < dstN; d++) {
      start[d] = pos;
      if (scale >= 1) {
        var a = d * scale, b = a + scale, tot = 0, s0 = Math.floor(a), s1 = Math.min(srcN, Math.ceil(b));
        for (var s = s0; s < s1; s++) {
          var ww = Math.min(b, s + 1) - Math.max(a, s);
          if (ww > 1e-6) { idx.push(s); wt.push(ww); tot += ww; pos++; }
        }
        for (var k = start[d]; k < pos; k++) wt[k] /= tot;
      } else {
        var cpos = (d + 0.5) * scale - 0.5, f0 = Math.floor(cpos), fr = cpos - f0;
        idx.push(Math.max(0, Math.min(srcN - 1, f0))); wt.push(1 - fr);
        idx.push(Math.max(0, Math.min(srcN - 1, f0 + 1))); wt.push(fr);
        pos += 2;
      }
      len[d] = pos - start[d];
    }
    return { start: start, len: len, idx: Int32Array.from(idx), wt: Float32Array.from(wt) };
  }

  // RGBA bytes (sw×sh) → Float32 RGB (dw×dh), alpha composited onto white.
  function resampleRGB(data, sw, sh, dw, dh) {
    var wx = weights1D(sw, dw), wy = weights1D(sh, dh);
    var tmp = new Float32Array(dw * sh * 3);
    for (var y = 0; y < sh; y++) {
      var row = y * sw * 4, orow = y * dw * 3;
      for (var x = 0; x < dw; x++) {
        var r = 0, g = 0, b = 0, st = wx.start[x], en = st + wx.len[x];
        for (var k = st; k < en; k++) {
          var p = row + wx.idx[k] * 4, w = wx.wt[k], al = data[p + 3] / 255, wh = 255 * (1 - al);
          r += w * (data[p] * al + wh); g += w * (data[p + 1] * al + wh); b += w * (data[p + 2] * al + wh);
        }
        var o = orow + x * 3; tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = b;
      }
    }
    var out = new Float32Array(dw * dh * 3);
    for (var yy = 0; yy < dh; yy++) {
      var st2 = wy.start[yy], en2 = st2 + wy.len[yy], orow2 = yy * dw * 3;
      for (var k2 = st2; k2 < en2; k2++) {
        var srow = wy.idx[k2] * dw * 3, w2 = wy.wt[k2];
        for (var i = 0; i < dw * 3; i++) out[orow2 + i] += w2 * tmp[srow + i];
      }
    }
    return out;
  }

  // ───────────────────────── colour ─────────────────────────
  var SRGB_LIN = (function () {
    var t = new Float32Array(256);
    for (var i = 0; i < 256; i++) { var c = i / 255; t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
    return t;
  })();
  function toLin(v) { v = v < 0 ? 0 : v > 255 ? 255 : v; var i = v | 0, f = v - i; return i >= 255 ? SRGB_LIN[255] : SRGB_LIN[i] * (1 - f) + SRGB_LIN[i + 1] * f; }
  function labF(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgbToLab(rgb, n) {
    var lab = new Float32Array(n * 3);
    for (var i = 0; i < n; i++) {
      var o = i * 3, r = toLin(rgb[o]), g = toLin(rgb[o + 1]), b = toLin(rgb[o + 2]);
      var X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
      var Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      var Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
      var fx = labF(X), fy = labF(Y), fz = labF(Z);
      lab[o] = 116 * fy - 16; lab[o + 1] = 500 * (fx - fy); lab[o + 2] = 200 * (fy - fz);
    }
    return lab;
  }

  // Edge-preserving smoothing on interleaved Lab.
  function bilateral(src, w, h, r, sigS, sigR) {
    var dst = new Float32Array(src.length), K = 2 * r + 1, sw = new Float32Array(K * K);
    for (var dy = -r; dy <= r; dy++) for (var dx = -r; dx <= r; dx++) sw[(dy + r) * K + dx + r] = Math.exp(-(dx * dx + dy * dy) / (2 * sigS * sigS));
    var LUTN = 1024, maxD2 = 9 * sigR * sigR, lut = new Float32Array(LUTN + 1), lsc = LUTN / maxD2;
    for (var q = 0; q <= LUTN; q++) lut[q] = Math.exp(-(q / lsc) / (2 * sigR * sigR));
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var o = (y * w + x) * 3, L0 = src[o], A0 = src[o + 1], B0 = src[o + 2];
        var sL = 0, sA = 0, sB = 0, sWt = 0;
        for (var ky = -r; ky <= r; ky++) {
          var yy = y + ky; if (yy < 0 || yy >= h) continue;
          for (var kx = -r; kx <= r; kx++) {
            var xx = x + kx; if (xx < 0 || xx >= w) continue;
            var p = (yy * w + xx) * 3, dL = src[p] - L0, dA = src[p + 1] - A0, dB = src[p + 2] - B0;
            var d2 = dL * dL + dA * dA + dB * dB;
            if (d2 >= maxD2) continue;
            var wgt = sw[(ky + r) * K + kx + r] * lut[(d2 * lsc) | 0];
            sL += wgt * src[p]; sA += wgt * src[p + 1]; sB += wgt * src[p + 2]; sWt += wgt;
          }
        }
        dst[o] = sL / sWt; dst[o + 1] = sA / sWt; dst[o + 2] = sB / sWt;
      }
    }
    return dst;
  }

  // Separable Gaussian blur of an interleaved C-channel float image.
  function gaussBlur(src, w, h, C, sigma) {
    var r = Math.max(1, Math.ceil(sigma * 2.5)), K = new Float32Array(2 * r + 1), ks = 0;
    for (var i = -r; i <= r; i++) { K[i + r] = Math.exp(-i * i / (2 * sigma * sigma)); ks += K[i + r]; }
    for (var i2 = 0; i2 < K.length; i2++) K[i2] /= ks;
    var tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) for (var c = 0; c < C; c++) {
      var s = 0;
      for (var k = -r; k <= r; k++) { var xx = x + k; xx = xx < 0 ? 0 : xx >= w ? w - 1 : xx; s += K[k + r] * src[(y * w + xx) * C + c]; }
      tmp[(y * w + x) * C + c] = s;
    }
    for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) for (var c2 = 0; c2 < C; c2++) {
      var s2 = 0;
      for (var k2 = -r; k2 <= r; k2++) { var yy = y2 + k2; yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy; s2 += K[k2 + r] * tmp[(yy * w + x2) * C + c2]; }
      out[(y2 * w + x2) * C + c2] = s2;
    }
    return out;
  }

  // Texture-adaptive smoothing: busy areas (seed heads, feathers, grass) get a strong blur so they
  // read as one soft area; calm areas get the edge-preserving bilateral result.
  function adaptiveSmooth(lab0, labBil, alpha, w, h, sigma) {
    var blur = gaussBlur(lab0, w, h, 3, sigma), n = w * h, out = new Float32Array(n * 3);
    for (var i = 0; i < n; i++) {
      var a = alpha[i], o = i * 3;
      out[o] = labBil[o] + a * (blur[o] - labBil[o]);
      out[o + 1] = labBil[o + 1] + a * (blur[o + 1] - labBil[o + 1]);
      out[o + 2] = labBil[o + 2] + a * (blur[o + 2] - labBil[o + 2]);
    }
    return out;
  }

  // Texture = oscillation. In a K×K window, compare the total variation (sum of |steps|) with the
  // range (max − min): a single edge or a smooth gradient goes up once (ratio ≈ 1); stripes, seeds,
  // feathers and grass go up and down many times. The window grows as detail drops, so at detail 1
  // zebra stripes count as texture while at detail 5 they stay as shapes.
  // Returns { alpha: 0..1 how much to blur, energy: per-pixel texture energy for merging }.
  function oscillationTexture(lab, w, h, K) {
    var n = w * h, r = K >> 1, tv = new Float32Array(n), rng = new Float32Array(n);
    var tmpMax = new Float32Array(n), tmpMin = new Float32Array(n), mx = new Float32Array(n), mn = new Float32Array(n);
    for (var c = 0; c < 3; c++) {
      // |∇| for this channel (Euclidean, so a diagonal edge is not mistaken for texture)
      var g = new Float32Array(n);
      for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
        var i = y * w + x, v = lab[i * 3 + c];
        var gx = x < w - 1 ? lab[(i + 1) * 3 + c] - v : 0, gy = y < h - 1 ? lab[(i + w) * 3 + c] - v : 0;
        g[i] = Math.sqrt(gx * gx + gy * gy);
      }
      var gs = boxSum(g, w, h, r);
      // sliding max / min (separable)
      for (var y1 = 0; y1 < h; y1++) for (var x1 = 0; x1 < w; x1++) {
        var a = -Infinity, b = Infinity, x0 = Math.max(0, x1 - r), xe = Math.min(w - 1, x1 + r);
        for (var xx = x0; xx <= xe; xx++) { var vv = lab[(y1 * w + xx) * 3 + c]; if (vv > a) a = vv; if (vv < b) b = vv; }
        tmpMax[y1 * w + x1] = a; tmpMin[y1 * w + x1] = b;
      }
      for (var y2 = 0; y2 < h; y2++) for (var x2 = 0; x2 < w; x2++) {
        var a2 = -Infinity, b2 = Infinity, y0 = Math.max(0, y2 - r), ye = Math.min(h - 1, y2 + r);
        for (var yy = y0; yy <= ye; yy++) { var k = yy * w + x2; if (tmpMax[k] > a2) a2 = tmpMax[k]; if (tmpMin[k] < b2) b2 = tmpMin[k]; }
        mx[y2 * w + x2] = a2; mn[y2 * w + x2] = b2;
      }
      for (var j = 0; j < n; j++) { tv[j] += gs[j]; rng[j] += mx[j] - mn[j]; }
    }
    var alpha = new Float32Array(n), energy = new Float32Array(n);
    for (var q = 0; q < n; q++) {
      var O = tv[q] / (K * rng[q] + 1e-3);              // 1…1.4 for one edge, ≈2·(number of stripes) for stripes
      var osc = (O - 1.5) / 1.0; osc = osc < 0 ? 0 : osc > 1 ? 1 : osc;
      var amp = rng[q] / 3;                              // mean channel range
      alpha[q] = osc * (amp > 2 ? 1 : amp / 2);
      energy[q] = osc * amp * amp;
      if (LineArt.debug) (LineArt.debugO || (LineArt.debugO = new Float32Array(n)))[q] = O;
    }
    return { alpha: gaussBlur(alpha, w, h, 1, 1.2), energy: gaussBlur(energy, w, h, 1, 1.2) };
  }
  function boxSum(src, w, h, r) {
    var n = w * h, tmp = new Float32Array(n), out = new Float32Array(n);
    for (var y = 0; y < h; y++) {
      var s = 0, row = y * w;
      for (var x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
      for (var x2 = 0; x2 < w; x2++) {
        tmp[row + x2] = s;
        s += src[row + Math.min(w - 1, x2 + r + 1)] - src[row + Math.max(0, x2 - r)];
      }
    }
    for (var x3 = 0; x3 < w; x3++) {
      var s2 = 0;
      for (var y3 = -r; y3 <= r; y3++) s2 += tmp[Math.min(h - 1, Math.max(0, y3)) * w + x3];
      for (var y4 = 0; y4 < h; y4++) {
        out[y4 * w + x3] = s2;
        s2 += tmp[Math.min(h - 1, y4 + r + 1) * w + x3] - tmp[Math.max(0, y4 - r) * w + x3];
      }
    }
    return out;
  }

  // ───────────────────────── connected components ─────────────────────────
  // 4-connected components of equal `key` values. Returns { id: Int32Array, count, size: Int32Array }.
  function ccl(key, w, h) {
    var n = w * h, id = new Int32Array(n).fill(-1), stack = new Int32Array(n), sizes = [], count = 0;
    for (var s = 0; s < n; s++) {
      if (id[s] >= 0) continue;
      var k = key[s], sp = 0, sz = 0;
      id[s] = count; stack[sp++] = s;
      while (sp > 0) {
        var p = stack[--sp], x = p % w; sz++;
        if (x > 0 && id[p - 1] < 0 && key[p - 1] === k) { id[p - 1] = count; stack[sp++] = p - 1; }
        if (x < w - 1 && id[p + 1] < 0 && key[p + 1] === k) { id[p + 1] = count; stack[sp++] = p + 1; }
        if (p >= w && id[p - w] < 0 && key[p - w] === k) { id[p - w] = count; stack[sp++] = p - w; }
        if (p < n - w && id[p + w] < 0 && key[p + w] === k) { id[p + w] = count; stack[sp++] = p + w; }
      }
      sizes.push(sz); count++;
    }
    return { id: id, count: count, size: Int32Array.from(sizes) };
  }

  // Merge every component smaller than minSize into the neighbour it shares the longest border
  // with (preferring big neighbours). Modifies ids in place; returns compacted { id, count, size }.
  function absorbSmall(ids, w, h, count, sizes, minSize) {
    var n = w * h, size = Float64Array.from(sizes), perComp = typeof minSize !== 'number';
    for (var pass = 0; pass < 8; pass++) {
      var small = new Uint8Array(count), any = false;
      for (var c = 0; c < count; c++) if (size[c] > 0 && size[c] < (perComp ? minSize[c] : minSize)) { small[c] = 1; any = true; }
      if (!any) break;
      var border = new Map();
      var addB = function (a, b) { var key = a * count + b; border.set(key, (border.get(key) || 0) + 1); };
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var i = y * w + x, a = ids[i];
          if (x < w - 1) { var b = ids[i + 1]; if (a !== b) { if (small[a]) addB(a, b); if (small[b]) addB(b, a); } }
          if (y < h - 1) { var b2 = ids[i + w]; if (a !== b2) { if (small[a]) addB(a, b2); if (small[b2]) addB(b2, a); } }
        }
      }
      var best = new Int32Array(count).fill(-1), bestScore = new Float64Array(count);
      border.forEach(function (len, key) {
        var a = Math.floor(key / count), b = key - a * count;
        var score = len * (small[b] ? 1 : 1000) + size[b] * 1e-9;
        if (score > bestScore[a]) { bestScore[a] = score; best[a] = b; }
      });
      // Resolve chains small→small→…; break cycles at the largest member.
      var root = new Int32Array(count);
      for (var c2 = 0; c2 < count; c2++) root[c2] = c2;
      for (var c3 = 0; c3 < count; c3++) {
        if (!small[c3] || best[c3] < 0) continue;
        var cur = c3, steps = 0;
        while (small[cur] && best[cur] >= 0 && steps < count) { cur = best[cur]; steps++; if (cur === c3) break; }
        if (cur === c3 && steps > 0) { best[c3] = -1; continue; }  // cycle: c3 becomes the anchor
        root[c3] = cur;
      }
      // flatten
      for (var c4 = 0; c4 < count; c4++) { var r = c4, g = 0; while (root[r] !== r && g++ < count) r = root[r]; root[c4] = r; }
      var changed = false;
      for (var c5 = 0; c5 < count; c5++) if (root[c5] !== c5) { size[root[c5]] += size[c5]; size[c5] = 0; changed = true; }
      if (!changed) break;
      for (var j = 0; j < n; j++) ids[j] = root[ids[j]];
    }
    // compact
    var map = new Int32Array(count).fill(-1), nc = 0, nsize = [];
    for (var k = 0; k < n; k++) {
      var v = ids[k];
      if (map[v] < 0) { map[v] = nc++; nsize.push(0); }
      ids[k] = map[v]; nsize[map[v]]++;
    }
    return { id: ids, count: nc, size: Int32Array.from(nsize) };
  }

  // Per-component minimum sizes: the biggest piece of each source region only has to clear
  // `mainMin` (so small-but-distinct regions like pupils survive); any other piece the smoothing
  // split off is a fragment and has to clear `fragMin`.
  function fragmentMins(comp, srcIds, fragMin, mainMin) {
    var best = new Map(), mins = new Float64Array(comp.count), firstPix = new Int32Array(comp.count).fill(-1);
    for (var i = 0; i < comp.id.length; i++) { var c = comp.id[i]; if (firstPix[c] < 0) firstPix[c] = i; }
    for (var c2 = 0; c2 < comp.count; c2++) {
      var src = srcIds[firstPix[c2]], b = best.get(src);
      if (b === undefined || comp.size[c2] > comp.size[b]) best.set(src, c2);
    }
    for (var c3 = 0; c3 < comp.count; c3++) mins[c3] = best.get(srcIds[firstPix[c3]]) === c3 ? mainMin : fragMin;
    return mins;
  }

  // ───────────────────────── SLIC ─────────────────────────
  function slic(lab, w, h, K, m, iters) {
    var n = w * h, s = Math.max(2, Math.sqrt(n / K));
    var cxA = [], cyA = [];
    for (var gy = s / 2; gy < h; gy += s) for (var gx = s / 2; gx < w; gx += s) {
      var bx = Math.floor(gx), by = Math.floor(gy), bestG = Infinity, px = bx, py = by;
      for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
        var x = bx + dx, y = by + dy;
        if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
        var l = (y * w + x + 1) * 3, r = (y * w + x - 1) * 3, u = ((y - 1) * w + x) * 3, d = ((y + 1) * w + x) * 3, g = 0;
        for (var c = 0; c < 3; c++) { var a1 = lab[l + c] - lab[r + c], a2 = lab[u + c] - lab[d + c]; g += a1 * a1 + a2 * a2; }
        if (g < bestG) { bestG = g; px = x; py = y; }
      }
      cxA.push(px); cyA.push(py);
    }
    var nc = cxA.length, cx = Float64Array.from(cxA), cy = Float64Array.from(cyA);
    var cL = new Float64Array(nc), cA = new Float64Array(nc), cB = new Float64Array(nc);
    for (var k = 0; k < nc; k++) { var o = ((cy[k] | 0) * w + (cx[k] | 0)) * 3; cL[k] = lab[o]; cA[k] = lab[o + 1]; cB[k] = lab[o + 2]; }
    var label = new Int32Array(n), dist = new Float32Array(n), mS = (m / s) * (m / s);
    var sL = new Float64Array(nc), sA = new Float64Array(nc), sB = new Float64Array(nc), sX = new Float64Array(nc), sY = new Float64Array(nc), sN = new Float64Array(nc);
    for (var it = 0; it < iters; it++) {
      dist.fill(Infinity);
      for (var k2 = 0; k2 < nc; k2++) {
        var x0 = Math.max(0, Math.floor(cx[k2] - s)), x1 = Math.min(w - 1, Math.ceil(cx[k2] + s));
        var y0 = Math.max(0, Math.floor(cy[k2] - s)), y1 = Math.min(h - 1, Math.ceil(cy[k2] + s));
        var L = cL[k2], A = cA[k2], B = cB[k2], X = cx[k2], Y = cy[k2];
        for (var yy = y0; yy <= y1; yy++) {
          var ddy = (yy - Y) * (yy - Y) * mS, row = yy * w;
          for (var xx = x0; xx <= x1; xx++) {
            var i = row + xx, p = i * 3, dl = lab[p] - L, da = lab[p + 1] - A, db = lab[p + 2] - B;
            var D = dl * dl + da * da + db * db + ddy + (xx - X) * (xx - X) * mS;
            if (D < dist[i]) { dist[i] = D; label[i] = k2; }
          }
        }
      }
      sL.fill(0); sA.fill(0); sB.fill(0); sX.fill(0); sY.fill(0); sN.fill(0);
      for (var j = 0; j < n; j++) {
        var lb = label[j], q = j * 3;
        sL[lb] += lab[q]; sA[lb] += lab[q + 1]; sB[lb] += lab[q + 2]; sX[lb] += j % w; sY[lb] += (j / w) | 0; sN[lb]++;
      }
      for (var k3 = 0; k3 < nc; k3++) if (sN[k3] > 0) {
        var inv = 1 / sN[k3];
        cL[k3] = sL[k3] * inv; cA[k3] = sA[k3] * inv; cB[k3] = sB[k3] * inv; cx[k3] = sX[k3] * inv; cy[k3] = sY[k3] * inv;
      }
    }
    return { label: label, step: s };
  }

  // ───────────────────────── binary heap ─────────────────────────
  function Heap() { this.p = []; this.d = []; }
  Heap.prototype.push = function (prio, data) {
    var p = this.p, d = this.d, i = p.length;
    p.push(prio); d.push(data);
    while (i > 0) {
      var par = (i - 1) >> 1;
      if (p[par] <= prio) break;
      p[i] = p[par]; d[i] = d[par]; i = par;
    }
    p[i] = prio; d[i] = data;
  };
  Heap.prototype.pop = function () {
    var p = this.p, d = this.d, top = d[0], topP = p[0];
    var lp = p.pop(), ld = d.pop(), n = p.length;
    if (n > 0) {
      var i = 0;
      while (true) {
        var l = 2 * i + 1, r = l + 1, m = i, mp = lp;
        if (l < n && p[l] < mp) { m = l; mp = p[l]; }
        if (r < n && p[r] < mp) { m = r; mp = p[r]; }
        if (m === i) break;
        p[i] = p[m]; d[i] = d[m]; i = m;
      }
      p[i] = lp; d[i] = ld;
    }
    this.lastP = topP;
    return top;
  };
  Heap.prototype.size = function () { return this.p.length; };

  // ───────────────────────── region adjacency graph ─────────────────────────
  function buildRAG(ids, count, lab, labEdge, texture, w, h) {
    var n = w * h, sL = new Float64Array(count), sA = new Float64Array(count), sB = new Float64Array(count), N = new Float64Array(count);
    var sT = new Float64Array(count);
    for (var i = 0; i < n; i++) {
      var r = ids[i], o = i * 3;
      sL[r] += lab[o]; sA[r] += lab[o + 1]; sB[r] += lab[o + 2]; N[r]++; sT[r] += texture[i];
    }
    var adj = new Array(count);
    for (var c = 0; c < count; c++) adj[c] = new Map();
    var eA = [], eB = [], eLen = [], eSum = [];
    var add = function (a, b, de) {
      var e = adj[a].get(b);
      if (e === undefined) { e = eA.length; eA.push(a); eB.push(b); eLen.push(0); eSum.push(0); adj[a].set(b, e); adj[b].set(a, e); }
      eLen[e]++; eSum[e] += de;
    };
    // Boundary contrast is measured across a 3-pixel span (p-1 … q+1) so soft-but-real edges
    // still count, while smooth gradients (sky!) give almost nothing.
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var p = y * w + x, a = ids[p];
      if (x < w - 1 && ids[p + 1] !== a) add(a, ids[p + 1], pixDE(labEdge, x > 0 ? p - 1 : p, x < w - 2 ? p + 2 : p + 1));
      if (y < h - 1 && ids[p + w] !== a) add(a, ids[p + w], pixDE(labEdge, y > 0 ? p - w : p, y < h - 2 ? p + 2 * w : p + w));
    }
    return { count: count, sL: sL, sA: sA, sB: sB, N: N, sT: sT, adj: adj, eA: eA, eB: eB, eLen: eLen, eSum: eSum,
      alive: new Uint8Array(count).fill(1), ver: new Int32Array(count), parent: Int32Array.from({ length: count }, function (_, k) { return k; }),
      nAlive: count };
  }
  function pixDE(lab, p, q) {
    p *= 3; q *= 3;
    var a = lab[p] - lab[q], b = lab[p + 1] - lab[q + 1], c = lab[p + 2] - lab[q + 2];
    return Math.sqrt(a * a + b * b + c * c);
  }
  var TEX2 = 100;    // texture energy scale (ΔE²): regions this busy inside merge much more easily
  function regionDist(g, a, b, e) {
    var na = g.N[a], nb = g.N[b];
    var dL = g.sL[a] / na - g.sL[b] / nb, dA = g.sA[a] / na - g.sA[b] / nb, dB = g.sB[a] / na - g.sB[b] / nb;
    var dc = Math.sqrt(dL * dL + dA * dA + dB * dB);
    var de = g.eSum[e] / g.eLen[e];
    // Smooth gradient: means differ but the shared border is soft → treat as the same area.
    var base = Math.min(dc, 1.5 * de + 0.5);
    // A crisp edge between similar colours (petal creases) counts a bit extra.
    base += 0.3 * Math.max(0, de - dc);
    // Two pieces of the same busy texture (feathers, seeds, grass) → differences matter less.
    // Textured-vs-smooth borders (seed head vs petals) are real, so use the calmer side.
    var ta = g.sT[a] / na, tb = g.sT[b] / nb, tex = ta < tb ? ta : tb;
    return base / Math.sqrt(1 + tex / TEX2);
  }
  // Is region r's colour (nearly) a mix of two of its neighbours' colours? (edge halo / blend band)
  function isBlend(g, r, nb) {
    var n = g.N[r], L = g.sL[r] / n, A = g.sA[r] / n, B = g.sB[r] / n;
    for (var i = 0; i < nb.length; i++) for (var j = i + 1; j < nb.length; j++) {
      var p = nb[i], q = nb[j], np = g.N[p], nq = g.N[q];
      var pL = g.sL[p] / np, pA = g.sA[p] / np, pB = g.sB[p] / np;
      var dL = g.sL[q] / nq - pL, dA = g.sA[q] / nq - pA, dB = g.sB[q] / nq - pB, dd = dL * dL + dA * dA + dB * dB;
      if (dd < 400) continue;                                   // neighbours too alike to blend
      var t = ((L - pL) * dL + (A - pA) * dA + (B - pB) * dB) / dd;
      if (t < 0.1 || t > 0.9) continue;
      var eL = pL + t * dL - L, eA = pA + t * dA - A, eB = pB + t * dB - B;
      if (eL * eL + eA * eA + eB * eB < 64) return true;       // within ΔE 8 of the mixing line
    }
    return false;
  }
  function mergeRegions(g, a, b) {
    // survivor = bigger
    if (g.N[b] > g.N[a]) { var t = a; a = b; b = t; }
    g.sL[a] += g.sL[b]; g.sA[a] += g.sA[b]; g.sB[a] += g.sB[b]; g.N[a] += g.N[b];
    g.sT[a] += g.sT[b];
    var adjA = g.adj[a], adjB = g.adj[b];
    adjA.delete(b);
    adjB.forEach(function (e, c) {
      if (c === a) return;
      var adjC = g.adj[c];
      adjC.delete(b);
      var e2 = adjA.get(c);
      if (e2 !== undefined) { g.eLen[e2] += g.eLen[e]; g.eSum[e2] += g.eSum[e]; }
      else { adjA.set(c, e); adjC.set(a, e); g.eA[e] = a; g.eB[e] = c; }
    });
    g.adj[b] = null; g.alive[b] = 0; g.parent[b] = a; g.ver[a]++; g.ver[b]++; g.nAlive--;
    return a;
  }
  function findRoot(g, r) { while (g.parent[r] !== r) r = g.parent[r]; return r; }

  // Generic heap-driven merging. prio(a,b,e,d) → number; stop(d, prio, a, b) → true to stop.
  function mergeLoop(g, prioFn, stopFn) {
    var heap = new Heap();
    var pushEdges = function (a) {
      g.adj[a].forEach(function (e, c) {
        var d = regionDist(g, a, c, e);
        heap.push(prioFn(a, c, d), [a, c, g.ver[a], g.ver[c], d]);
      });
    };
    for (var a = 0; a < g.count; a++) if (g.alive[a]) {
      g.adj[a].forEach(function (e, c) {
        if (c < a) return;
        var d = regionDist(g, a, c, e);
        heap.push(prioFn(a, c, d), [a, c, g.ver[a], g.ver[c], d]);
      });
    }
    while (heap.size() > 0) {
      var it = heap.pop(), x = it[0], y = it[1];
      if (!g.alive[x] || !g.alive[y] || g.ver[x] !== it[2] || g.ver[y] !== it[3]) continue;
      var verdict = stopFn(it[4], heap.lastP, x, y);
      if (verdict === true || verdict === 1) break;
      if (verdict === 2) continue;
      var s = mergeRegions(g, x, y);
      pushEdges(s);
    }
  }

  // Render RAG roots back onto pixels; returns compact ids.
  function renderRAG(g, baseIds, n) {
    var root = new Int32Array(g.count), map = new Int32Array(g.count).fill(-1), nc = 0;
    for (var c = 0; c < g.count; c++) root[c] = findRoot(g, c);
    var out = new Int32Array(n);
    for (var i = 0; i < n; i++) { var r = root[baseIds[i]]; if (map[r] < 0) map[r] = nc++; out[i] = map[r]; }
    return { id: out, count: nc, rootOf: root, compactOf: map };
  }

  // Max inscribed radius per region (chamfer 3-4 distance to a different region / image edge).
  function maxInscribed(ids, count, w, h, coreR) {
    var n = w * h, D = new Float32Array(n), BIG = 1e9;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var i = y * w + x, v = ids[i];
      var edge = x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        ids[i - 1] !== v || ids[i + 1] !== v || ids[i - w] !== v || ids[i + w] !== v;
      D[i] = edge ? 1 : BIG;
    }
    var R2 = Math.SQRT2;
    for (var y1 = 1; y1 < h; y1++) for (var x1 = 1; x1 < w - 1; x1++) {
      var j = y1 * w + x1; if (D[j] <= 1) continue;
      var v1 = ids[j], m = D[j];
      if (ids[j - 1] === v1) m = Math.min(m, D[j - 1] + 1);
      if (ids[j - w] === v1) m = Math.min(m, D[j - w] + 1);
      if (ids[j - w - 1] === v1) m = Math.min(m, D[j - w - 1] + R2);
      if (ids[j - w + 1] === v1) m = Math.min(m, D[j - w + 1] + R2);
      D[j] = m;
    }
    for (var y2 = h - 2; y2 >= 0; y2--) for (var x2 = w - 2; x2 >= 1; x2--) {
      var k = y2 * w + x2; if (D[k] <= 1) continue;
      var v2 = ids[k], m2 = D[k];
      if (ids[k + 1] === v2) m2 = Math.min(m2, D[k + 1] + 1);
      if (ids[k + w] === v2) m2 = Math.min(m2, D[k + w] + 1);
      if (ids[k + w + 1] === v2) m2 = Math.min(m2, D[k + w + 1] + R2);
      if (ids[k + w - 1] === v2) m2 = Math.min(m2, D[k + w - 1] + R2);
      D[k] = m2;
    }
    var mx = new Float32Array(count), core = new Float64Array(count);
    for (var q = 0; q < n; q++) { var dq = D[q], iq = ids[q]; if (dq < BIG && dq > mx[iq]) mx[iq] = dq; if (dq >= coreR) core[iq]++; }
    return { max: mx, core: core };
  }

  // Chamfer (1, √2) distance, propagated only between pixels of the same region.
  // seeds: D=0 where seed, else BIG; boundary semantics are up to the caller.
  function chamferSameRegion(D, ids, w, h) {
    var R2 = Math.SQRT2;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var j = y * w + x, v = ids[j], m = D[j];
      if (x > 0 && ids[j - 1] === v && D[j - 1] + 1 < m) m = D[j - 1] + 1;
      if (y > 0) {
        if (ids[j - w] === v && D[j - w] + 1 < m) m = D[j - w] + 1;
        if (x > 0 && ids[j - w - 1] === v && D[j - w - 1] + R2 < m) m = D[j - w - 1] + R2;
        if (x < w - 1 && ids[j - w + 1] === v && D[j - w + 1] + R2 < m) m = D[j - w + 1] + R2;
      }
      D[j] = m;
    }
    for (var y2 = h - 1; y2 >= 0; y2--) for (var x2 = w - 1; x2 >= 0; x2--) {
      var k = y2 * w + x2, v2 = ids[k], m2 = D[k];
      if (x2 < w - 1 && ids[k + 1] === v2 && D[k + 1] + 1 < m2) m2 = D[k + 1] + 1;
      if (y2 < h - 1) {
        if (ids[k + w] === v2 && D[k + w] + 1 < m2) m2 = D[k + w] + 1;
        if (x2 < w - 1 && ids[k + w + 1] === v2 && D[k + w + 1] + R2 < m2) m2 = D[k + w + 1] + R2;
        if (x2 > 0 && ids[k + w - 1] === v2 && D[k + w - 1] + R2 < m2) m2 = D[k + w - 1] + R2;
      }
      D[k] = m2;
    }
  }

  // Per-region morphological opening with a disc of radius r: keeps only the parts of each region a
  // crayon-sized disc can reach. Thin tails, halos along edges and hair-thin gaps are handed to the
  // neighbouring regions. (The image edge does not count as a border here.)
  function openRegions(ids, lab, w, h, r) {
    var n = w * h, BIG = 1e9, D = new Float32Array(n);
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var i = y * w + x, v = ids[i];
      var edge = (x > 0 && ids[i - 1] !== v) || (x < w - 1 && ids[i + 1] !== v) || (y > 0 && ids[i - w] !== v) || (y < h - 1 && ids[i + w] !== v);
      D[i] = edge ? 0 : BIG;
    }
    chamferSameRegion(D, ids, w, h);              // distance to the region border
    var core = r - 0.5, D2 = new Float32Array(n);
    for (var i2 = 0; i2 < n; i2++) D2[i2] = D[i2] >= core ? 0 : BIG;
    chamferSameRegion(D2, ids, w, h);             // distance from the region's core
    var lim = r + 0.25, key = new Int32Array(n);
    for (var i3 = 0; i3 < n; i3++) key[i3] = D2[i3] <= lim ? -1 : ids[i3];   // -1 = kept
    // Each cut-off blob goes whole to the adjacent kept region whose mean colour is closest
    // (not split down the middle), so its far border stays on a real edge.
    var nr = 0;
    for (var q = 0; q < n; q++) if (ids[q] >= nr) nr = ids[q] + 1;
    var mL = new Float64Array(nr), mA = new Float64Array(nr), mB = new Float64Array(nr), mN = new Float64Array(nr);
    for (var q2 = 0; q2 < n; q2++) if (key[q2] < 0) { var rr = ids[q2], o = q2 * 3; mL[rr] += lab[o]; mA[rr] += lab[o + 1]; mB[rr] += lab[o + 2]; mN[rr]++; }
    var blobs = ccl(key, w, h), nb = blobs.count;
    var bL = new Float64Array(nb), bA = new Float64Array(nb), bB = new Float64Array(nb), bN = new Float64Array(nb), cand = new Array(nb);
    for (var q3 = 0; q3 < n; q3++) {
      if (key[q3] < 0) continue;
      var b = blobs.id[q3], o3 = q3 * 3;
      bL[b] += lab[o3]; bA[b] += lab[o3 + 1]; bB[b] += lab[o3 + 2]; bN[b]++;
      var x3 = q3 % w, nbrs = [x3 > 0 ? q3 - 1 : -1, x3 < w - 1 ? q3 + 1 : -1, q3 >= w ? q3 - w : -1, q3 < n - w ? q3 + w : -1];
      for (var t = 0; t < 4; t++) {
        var m = nbrs[t];
        if (m < 0 || key[m] >= 0 || ids[m] === key[q3]) continue;   // own region's core is not a target
        (cand[b] || (cand[b] = new Set())).add(ids[m]);
      }
    }
    var dest = new Int32Array(nb);
    for (var b2 = 0; b2 < nb; b2++) {
      var best = -1, bd = Infinity;
      if (!cand[b2]) { dest[b2] = -1; continue; }
      var cL = bL[b2] / bN[b2], cA = bA[b2] / bN[b2], cB = bB[b2] / bN[b2];
      cand[b2].forEach(function (rg) {
        if (mN[rg] === 0) return;
        var dl = mL[rg] / mN[rg] - cL, da = mA[rg] / mN[rg] - cA, db = mB[rg] / mN[rg] - cB, dd = dl * dl + da * da + db * db;
        if (dd < bd || (dd === bd && rg < best)) { bd = dd; best = rg; }
      });
      dest[b2] = best;
    }
    var out = new Int32Array(n);
    for (var i6 = 0; i6 < n; i6++) {
      if (key[i6] < 0) { out[i6] = ids[i6]; continue; }
      var dst = dest[blobs.id[i6]];
      out[i6] = dst >= 0 ? dst : ids[i6];
    }
    return out;
  }

  // ───────────────────────── smoothing / upscaling ─────────────────────────
  var K5 = [1, 4, 6, 4, 1];
  // One pass of a Gaussian-weighted majority filter (σ = sigma work px) — argmax of the blurred
  // region indicators, i.e. a discrete curvature flow: wiggles shrink, bumps round off, thin necks
  // pinch. Only pixels within the kernel radius of a border are touched. Pixels of regions smaller
  // than `protect` are left alone so pupils don't erode away.
  function modeFilter(ids, w, h, sigma, protect) {
    var n = w * h, r = Math.max(1, Math.ceil(sigma * 2)), K = 2 * r + 1, kw = new Float32Array(K);
    for (var t = -r; t <= r; t++) kw[t + r] = Math.exp(-t * t / (2 * sigma * sigma));
    var out = new Int32Array(n), cap = K * K, cand = new Int32Array(cap), cw = new Float32Array(cap);
    // distance (in pixels, chessboard) to the nearest border, capped at r+1
    var D = new Uint8Array(n).fill(255);
    for (var y0 = 0; y0 < h; y0++) for (var x0 = 0; x0 < w; x0++) {
      var i0 = y0 * w + x0, v0 = ids[i0];
      if ((x0 < w - 1 && ids[i0 + 1] !== v0) || (y0 < h - 1 && ids[i0 + w] !== v0) || (x0 > 0 && ids[i0 - 1] !== v0) || (y0 > 0 && ids[i0 - w] !== v0)) D[i0] = 0;
    }
    for (var pass = 0; pass < r + 1; pass++) {
      var lvl = pass + 1, any = false;
      for (var y1 = 0; y1 < h; y1++) for (var x1 = 0; x1 < w; x1++) {
        var i1 = y1 * w + x1; if (D[i1] <= lvl) continue;
        if ((x1 > 0 && D[i1 - 1] === pass) || (x1 < w - 1 && D[i1 + 1] === pass) || (y1 > 0 && D[i1 - w] === pass) || (y1 < h - 1 && D[i1 + w] === pass)) { D[i1] = lvl; any = true; }
      }
      if (!any) break;
    }
    var size = null;
    if (protect > 0) { var mxId = 0; for (var z = 0; z < n; z++) if (ids[z] > mxId) mxId = ids[z]; size = new Int32Array(mxId + 1); for (var z2 = 0; z2 < n; z2++) size[ids[z2]]++; }
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var i = y * w + x, v = ids[i];
      if (D[i] > r || (size && size[v] < protect)) { out[i] = v; continue; }
      var nc = 0;
      for (var dy = -r; dy <= r; dy++) {
        var yy = y + dy; yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy;
        var wy = kw[dy + r], row = yy * w;
        for (var dx = -r; dx <= r; dx++) {
          var xx = x + dx; xx = xx < 0 ? 0 : xx >= w ? w - 1 : xx;
          var l = ids[row + xx], wt = wy * kw[dx + r], f = -1;
          for (var c = 0; c < nc; c++) if (cand[c] === l) { f = c; break; }
          if (f < 0) { cand[nc] = l; cw[nc] = wt; nc++; } else cw[f] += wt;
        }
      }
      var best = v, bw = -1;
      for (var c2 = 0; c2 < nc; c2++) if (cw[c2] > bw || (cw[c2] === bw && cand[c2] === v)) { bw = cw[c2]; best = cand[c2]; }
      out[i] = best;
    }
    return out;
  }

  // Smoothed indicator of label L at source pixel (x,y): 5×5 binomial ([1,4,6,4,1]²) weighted count.
  // Wide enough that the upscaled outline is a smooth curve, not a staircase of work pixels.
  function indicator(ids, w, h, x, y, L) {
    var s = 0;
    for (var dy = -2; dy <= 2; dy++) {
      var yy = y + dy; yy = yy < 0 ? 0 : yy >= h ? h - 1 : yy;
      var wy = K5[dy + 2], row = yy * w, rs = 0;
      for (var dx = -2; dx <= 2; dx++) {
        var xx = x + dx; xx = xx < 0 ? 0 : xx >= w ? w - 1 : xx;
        if (ids[row + xx] === L) rs += K5[dx + 2];
      }
      s += wy * rs;
    }
    return s;
  }
  function upscale(ids, w, h, W, H) {
    var out = new Int32Array(W * H), sx = w / W, sy = h / H;
    var X0 = new Int32Array(W), X1 = new Int32Array(W), FX = new Float32Array(W);
    for (var X = 0; X < W; X++) {
      var fx = (X + 0.5) * sx - 0.5, x0 = Math.floor(fx);
      FX[X] = fx - x0; X0[X] = Math.max(0, Math.min(w - 1, x0)); X1[X] = Math.max(0, Math.min(w - 1, x0 + 1));
    }
    var cand = [0, 0, 0, 0];
    for (var Y = 0; Y < H; Y++) {
      var fy = (Y + 0.5) * sy - 0.5, y0 = Math.floor(fy), ty = fy - y0;
      var y0c = Math.max(0, Math.min(h - 1, y0)), y1c = Math.max(0, Math.min(h - 1, y0 + 1));
      var r0 = y0c * w, r1 = y1c * w, orow = Y * W;
      for (var X2 = 0; X2 < W; X2++) {
        var xa = X0[X2], xb = X1[X2];
        var a = ids[r0 + xa], b = ids[r0 + xb], c = ids[r1 + xa], d = ids[r1 + xb];
        if (a === b && a === c && a === d) { out[orow + X2] = a; continue; }
        var tx = FX[X2], nc = 0;
        cand[nc++] = a;
        if (b !== a) cand[nc++] = b;
        if (c !== a && c !== b) cand[nc++] = c;
        if (d !== a && d !== b && d !== c) cand[nc++] = d;
        var best = a, bv = -1;
        for (var k = 0; k < nc; k++) {
          var L = cand[k];
          var v = (1 - tx) * (1 - ty) * indicator(ids, w, h, xa, y0c, L) + tx * (1 - ty) * indicator(ids, w, h, xb, y0c, L) +
                  (1 - tx) * ty * indicator(ids, w, h, xa, y1c, L) + tx * ty * indicator(ids, w, h, xb, y1c, L);
          if (v > bv) { bv = v; best = L; }
        }
        out[orow + X2] = best;
      }
    }
    return out;
  }

  // Greedy graph colouring with 8-adjacency → Uint8 labels (adjacent regions always differ).
  function colourRegions(ids, count, W, H) {
    var pairs = new Set(), n = W * H;
    var addP = function (a, b) { if (a !== b) pairs.add(a < b ? a * count + b : b * count + a); };
    for (var y = 0; y < H; y++) {
      var row = y * W;
      for (var x = 0; x < W; x++) {
        var i = row + x, a = ids[i];
        if (x < W - 1) addP(a, ids[i + 1]);
        if (y < H - 1) {
          addP(a, ids[i + W]);
          if (x < W - 1) addP(a, ids[i + W + 1]);
          if (x > 0) addP(a, ids[i + W - 1]);
        }
      }
    }
    var nb = new Array(count);
    for (var c = 0; c < count; c++) nb[c] = [];
    pairs.forEach(function (k) { var a = Math.floor(k / count), b = k - a * count; nb[a].push(b); nb[b].push(a); });
    var order = Array.from({ length: count }, function (_, k) { return k; });
    order.sort(function (p, q) { return (nb[q].length - nb[p].length) || (p - q); });
    var col = new Int32Array(count).fill(-1), used = new Uint8Array(256 + 1);
    for (var oi = 0; oi < count; oi++) {
      var r = order[oi], list = nb[r];
      used.fill(0);
      for (var j = 0; j < list.length; j++) { var cc = col[list[j]]; if (cc >= 0 && cc < 256) used[cc] = 1; }
      var k2 = 0; while (k2 < 255 && used[k2]) k2++;
      col[r] = k2;
    }
    var label = new Uint8Array(n);
    for (var p2 = 0; p2 < n; p2++) label[p2] = col[ids[p2]];
    return label;
  }

  // ───────────────────────── makeArt ─────────────────────────
  function makeArt(photoCanvas, detail) {
    var t0 = now();
    var di = Math.max(1, Math.min(5, Math.round(+detail || 3))) - 1;
    var pw = photoCanvas.width, ph = photoCanvas.height;
    if (!pw || !ph) throw new Error('makeArt: empty photo');
    var src = photoCanvas.getContext('2d').getImageData(0, 0, pw, ph).data;

    // 1. work image
    // Never work above the photo's own resolution (a tiny picture just gets a smaller work image).
    var S = Math.max(24, Math.min(P.S[di], Math.max(pw, ph))), fS = S / P.S[di], sc = S / Math.max(pw, ph);
    var texK = Math.max(3, (Math.round(P.texK[di] * fS) | 1));
    var w = Math.max(8, Math.round(pw * sc)), h = Math.max(8, Math.round(ph * sc)), n = w * h;
    var rgb = resampleRGB(src, pw, ph, w, h);
    var lab0 = rgbToLab(rgb, n);
    // 2. smoothing
    var labBil = bilateral(lab0, w, h, 2, 1.6, 9);
    labBil = bilateral(labBil, w, h, 2, 1.6, 9);
    var texr = oscillationTexture(lab0, w, h, texK), tex = texr.energy;
    // Region colours come from the texture-smoothed image; border contrast from the
    // edge-preserving one (so blurring a seed head does not soften its outline).
    var lab = adaptiveSmooth(lab0, labBil, texr.alpha, w, h, texK * 0.35);
    var t1 = now();

    // 3. superpixels (+ connectivity)
    var sp = slic(lab, w, h, Math.max(16, P.nSP[di] * fS * fS), 10, 6);
    var comp = ccl(sp.label, w, h);
    comp = absorbSmall(comp.id, w, h, comp.count, comp.size, Math.max(2, sp.step * sp.step / 4));
    var t2 = now();

    // 4. merging
    var g = buildRAG(comp.id, comp.count, lab, labBil, tex, w, h);
    var minArea = P.minArea[di] * n, target = P.target[di], dSame = P.dSame[di];
    // phase 1: obvious same-colour merges, cheapest first
    mergeLoop(g, function (a, b, d) { return d; }, function (d) { return d >= dSame; });
    // phase 2: budget + min area. Small but very distinctive regions (pupils, eyes, a dark beak
    // tip) may stay down to a fifth of the minimum area.
    var areaN = n, keepFrac = 0.2, distinctD = 38;
    var isSmall = function (r) {
      var N = g.N[r];
      if (N >= minArea) {
        // a modest-sized band whose colour is just a mix of two neighbours (edge halo) also goes
        if (N >= minArea * 3) return false;
        var nb0 = []; g.adj[r].forEach(function (e, c) { nb0.push(c); });
        return isBlend(g, r, nb0);
      }
      if (N < minArea * keepFrac) return true;
      var minD = Infinity, nb = [];
      g.adj[r].forEach(function (e, c) { var dd = regionDist(g, r, c, e); if (dd < minD) minD = dd; nb.push(c); });
      if (minD < distinctD) return true;
      return isBlend(g, r, nb);   // an anti-aliased edge band between two colours is not a feature
    };
    var anySmall = function () { for (var r = 0; r < g.count; r++) if (g.alive[r] && isSmall(r)) return true; return false; };
    mergeLoop(g, function (a, b, d) {
      if (isSmall(a) || isSmall(b)) return d - 1e6;   // tiny regions go first, into their most similar neighbour
      var na = g.N[a], nb = g.N[b], nmin = na < nb ? na : nb;
      return d * Math.pow(nmin / areaN, 0.35);        // otherwise: similar colour + small size merge first
    }, function (d, prio, a, b) {
      if (g.nAlive > target) return 0;
      if (isSmall(a) || isSmall(b)) return 0;
      return anySmall() ? 2 : 1;
    });
    // phase 3: too-thin regions → most similar neighbour
    var minThick = P.minThick[di] * S / OUT_LONG;
    for (var pass = 0; pass < 4; pass++) {
      var rend = renderRAG(g, comp.id, n);
      var mi = maxInscribed(rend.id, rend.count, w, h, minThick);
      var thin = [];
      for (var c = 0; c < g.count; c++) {
        if (!g.alive[c]) continue;
        var cc = rend.compactOf[c];
        // thin = nowhere thick enough, or mostly a thin strip (halo along an edge, hair, grass blade)
        if (cc >= 0 && (mi.max[cc] < minThick || mi.core[cc] < 0.12 * g.N[c])) thin.push(c);
      }
      if (!thin.length || g.nAlive <= 1) break;
      thin.sort(function (p, q) { return g.N[p] - g.N[q]; });
      for (var ti = 0; ti < thin.length; ti++) {
        var tr = findRoot(g, thin[ti]);
        if (!g.alive[tr] || tr !== thin[ti] || g.nAlive <= 1) continue;
        var bestC = -1, bestD = Infinity;
        g.adj[tr].forEach(function (e, nbr) { var dd = regionDist(g, tr, nbr, e); if (dd < bestD) { bestD = dd; bestC = nbr; } });
        if (bestC >= 0) mergeRegions(g, tr, bestC);
      }
    }
    var t3 = now();

    // 5. smooth outlines at work res
    var rend2 = renderRAG(g, comp.id, n);
    if (LineArt.debug) LineArt.debug = { w: w, h: h, lab: lab, tex: tex, alpha: texr.alpha, sp: comp.id, merged: rend2.id };
    var sm = openRegions(rend2.id, lab, w, h, Math.max(1.2, 0.6 * minThick));
    var sig = P.smoothSigma[di] * S / 300;
    for (var si = 0; si < P.smooth[di]; si++) sm = modeFilter(sm, w, h, sig, minArea * 0.6);
    sm = modeFilter(sm, w, h, 1, minArea * 0.6);   // final light pass
    var c5 = ccl(sm, w, h);
    c5 = absorbSmall(c5.id, w, h, c5.count, c5.size, fragmentMins(c5, sm, minArea * 0.6, Math.max(4, minArea * 0.12)));
    var t4 = now();

    // 6. upscale
    var osc = OUT_LONG / Math.max(pw, ph);
    var W = Math.max(1, Math.round(pw * osc)), H = Math.max(1, Math.round(ph * osc));
    var big = upscale(c5.id, w, h, W, H);
    var c6 = ccl(big, W, H);
    var up2 = (W * H) / n;
    c6 = absorbSmall(c6.id, W, H, c6.count, c6.size, fragmentMins(c6, big, minArea * 0.6 * up2, Math.max(16, minArea * 0.12 * up2)));
    var t5 = now();

    // 7. labels
    var label = colourRegions(c6.id, c6.count, W, H);
    var t6 = now();
    var art = { W: W, H: H, label: label };
    // Non-contract extras (handy for debugging; safe to ignore).
    Object.defineProperty(art, '_info', { value: {
      detail: di + 1, work: [w, h], regions: c6.count,
      ms: { prep: t1 - t0, slic: t2 - t1, merge: t3 - t2, smooth: t4 - t3, upscale: t5 - t4, label: t6 - t5, total: t6 - t0 }
    }, enumerable: false });
    return art;
  }

  // ───────────────────────── traceArt: a page from lines the user drew ─────────────────────────
  // strokes: [{ p: [[x, y], …] }, …] with x, y in 0..1 of the photo. The hand wobble is smoothed,
  // every loose end is joined to the nearest other line (or the picture edge) when it is close,
  // and the page is whatever closed shapes result. A line that closes nothing simply disappears,
  // so a fill can never leak. Returns the same { W, H, label } as makeArt.
  var TRACE = { join: 0.06, edge: 0.035, wall: 3, crumb: 150 };
  function traceArt(photoCanvas, strokes) {
    var pw = photoCanvas.width, ph = photoCanvas.height, osc = OUT_LONG / Math.max(pw, ph);
    var W = Math.max(1, Math.round(pw * osc)), H = Math.max(1, Math.round(ph * osc)), n = W * H, i;
    var step = Math.max(3, W / 300), sm = [];
    (strokes || []).forEach(function (s) {
      if (!s || !s.p || !s.p.length) return;
      var p = s.p.map(function (q) { return [Math.max(0, Math.min(1, +q[0])) * (W - 1), Math.max(0, Math.min(1, +q[1])) * (H - 1)]; });
      var out = [p[0]];                                         // resample evenly…
      for (var k = 1; k < p.length; k++) {
        var a = out[out.length - 1], b = p[k], d = Math.hypot(b[0] - a[0], b[1] - a[1]);
        while (d >= step) { var t = step / d; a = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; out.push(a); d = Math.hypot(b[0] - a[0], b[1] - a[1]); }
      }
      out.push(p[p.length - 1]); p = out;
      for (var pass = 0; pass < 3; pass++) {                    // …then smooth the wobble
        var q2 = p.map(function (v) { return v.slice(); });
        for (var j = 1; j < p.length - 1; j++) { q2[j][0] = (p[j - 1][0] + 2 * p[j][0] + p[j + 1][0]) / 4; q2[j][1] = (p[j - 1][1] + 2 * p[j][1] + p[j + 1][1]) / 4; }
        p = q2;
      }
      sm.push(p);
    });
    var joins = [], R = TRACE.join * Math.max(W, H), E = TRACE.edge * Math.max(W, H);
    sm.forEach(function (p, si) {
      [0, p.length - 1].forEach(function (ei) {
        var e = p[ei], best = null, bd = R;
        sm.forEach(function (q, sj) {
          for (var vi = 0; vi < q.length; vi++) {
            if (sj === si && Math.abs(vi - ei) < Math.min(25, q.length * 0.5)) continue;
            var dd = Math.hypot(q[vi][0] - e[0], q[vi][1] - e[1]);
            if (dd < bd) { bd = dd; best = q[vi]; }
          }
        });
        var de = Math.min(e[0], e[1], W - 1 - e[0], H - 1 - e[1]);
        if (de < E && (!best || de < bd)) {
          var tt = e.slice();
          if (de === e[0]) tt[0] = 0; else if (de === e[1]) tt[1] = 0; else if (de === W - 1 - e[0]) tt[0] = W - 1; else tt[1] = H - 1;
          joins.push([e, tt]);
        } else if (best) joins.push([e, best]);
      });
    });
    var c = document.createElement('canvas'); c.width = W; c.height = H;
    var x = c.getContext('2d'); x.lineCap = 'round'; x.lineJoin = 'round'; x.lineWidth = TRACE.wall; x.strokeStyle = '#000';
    sm.forEach(function (p) { x.beginPath(); p.forEach(function (v, k) { if (k) x.lineTo(v[0], v[1]); else x.moveTo(v[0], v[1]); }); if (p.length === 1) x.lineTo(p[0][0] + 0.1, p[0][1]); x.stroke(); });
    joins.forEach(function (jn) { x.beginPath(); x.moveTo(jn[0][0], jn[0][1]); x.lineTo(jn[1][0], jn[1][1]); x.stroke(); });
    var d4 = x.getImageData(0, 0, W, H).data, key = new Uint8Array(n);
    for (i = 0; i < n; i++) key[i] = d4[i * 4 + 3] > 60 ? 1 : 0;       // 1 = under a drawn line
    var comp = ccl(key, W, H), id = comp.id, map = new Int32Array(comp.count).fill(-1), nc = 0, firstKey = new Int8Array(comp.count).fill(-1);
    for (i = 0; i < n; i++) if (firstKey[id[i]] < 0) firstKey[id[i]] = key[i];
    for (var cc = 0; cc < comp.count; cc++) if (firstKey[cc] === 0 && comp.size[cc] >= TRACE.crumb) map[cc] = nc++;   // real shapes (slivers between two lines are not)
    if (nc === 0) { nc = 1; for (i = 0; i < n; i++) id[i] = 0; }
    else {
      for (i = 0; i < n; i++) id[i] = map[id[i]];
      // every line pixel joins the nearest shape, so each shape reaches the middle of its outline
      var q = new Int32Array(n), qh = 0, qt = 0, pz, px, v;
      for (i = 0; i < n; i++) if (id[i] >= 0) q[qt++] = i;
      while (qh < qt) {
        pz = q[qh++]; px = pz % W; v = id[pz];
        if (px > 0 && id[pz - 1] < 0) { id[pz - 1] = v; q[qt++] = pz - 1; }
        if (px < W - 1 && id[pz + 1] < 0) { id[pz + 1] = v; q[qt++] = pz + 1; }
        if (pz >= W && id[pz - W] < 0) { id[pz - W] = v; q[qt++] = pz - W; }
        if (pz < n - W && id[pz + W] < 0) { id[pz + W] = v; q[qt++] = pz + W; }
      }
    }
    var art = { W: W, H: H, label: colourRegions(id, nc, W, H) };
    Object.defineProperty(art, '_info', { value: { traced: true, strokes: sm.length, joins: joins.length, regions: nc }, enumerable: false });
    return art;
  }

  // ───────────────────────── distance transform ─────────────────────────
  // Squared Euclidean distance transform in place (Felzenszwalb & Huttenlocher).
  function edt1d(f, n, d, v, z) {
    var k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
    for (var q = 1; q < n; q++) {
      var s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
    }
    k = 0;
    for (var q2 = 0; q2 < n; q2++) {
      while (z[k + 1] < q2) k++;
      var dq = q2 - v[k]; d[q2] = dq * dq + f[v[k]];
    }
  }
  function edt2(grid, W, H) {
    var m = Math.max(W, H), f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
    for (var x = 0; x < W; x++) {
      for (var y = 0; y < H; y++) f[y] = grid[y * W + x];
      edt1d(f, H, d, v, z);
      for (var y2 = 0; y2 < H; y2++) grid[y2 * W + x] = d[y2];
    }
    for (var y3 = 0; y3 < H; y3++) {
      var row = y3 * W;
      for (var x2 = 0; x2 < W; x2++) f[x2] = grid[row + x2];
      edt1d(f, W, d, v, z);
      for (var x3 = 0; x3 < W; x3++) grid[row + x3] = d[x3];
    }
  }

  // ───────────────────────── drawLines ─────────────────────────
  function lineDist2(art) {
    if (art._d2) return art._d2;
    var W = art.W, H = art.H, L = art.label, n = W * H, g = new Float32Array(n), BIG = 1e12;
    for (var y = 0; y < H; y++) {
      var row = y * W;
      for (var x = 0; x < W; x++) {
        var i = row + x, v = L[i];
        g[i] = ((x > 0 && L[i - 1] !== v) || (x < W - 1 && L[i + 1] !== v) ||
                (y > 0 && L[i - W] !== v) || (y < H - 1 && L[i + W] !== v)) ? 0 : BIG;
      }
    }
    edt2(g, W, H);
    try { Object.defineProperty(art, '_d2', { value: g, enumerable: false, configurable: true }); } catch (e) {}
    return g;
  }

  function drawLines(art, thick) {
    var W = art.W, H = art.H;
    var t = Math.max(1, Math.min(3, Math.round(+thick || 1)));
    var lw = LINE_WIDTH[t], hw = lw / 2;
    var d2 = lineDist2(art);
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    var img = ctx.createImageData(W, H), px = img.data;
    var lim = (hw + 0.5) * (hw + 0.5), frameW = lw + 1;  // frame a touch heavier than the lines
    var R = LINE_RGB[0], G = LINE_RGB[1], B = LINE_RGB[2];
    for (var y = 0; y < H; y++) {
      var row = y * W, ey = Math.min(y + 0.5, H - y - 0.5);
      for (var x = 0; x < W; x++) {
        var i = row + x, a = 0, dd = d2[i];
        if (dd < lim) {
          // pixel centre sits ≥ 0.5 px from the crack between the two labels
          var dc = Math.sqrt(dd) + 0.5;
          a = hw + 0.5 - dc; if (a > 1) a = 1;
        }
        var e = Math.min(ey, x + 0.5, W - x - 0.5);
        if (e < frameW + 0.5) { var af = frameW + 0.5 - e; if (af > 1) af = 1; if (af > a) a = af; }
        if (a > 0) { var o = i * 4; px[o] = R; px[o + 1] = G; px[o + 2] = B; px[o + 3] = Math.round(a * 255); }
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  // ───────────────────────── regions ─────────────────────────
  function regions(art) {
    if (art._regions) return art._regions;
    var W = art.W, H = art.H, c = ccl(art.label, W, H), id = c.id, count = c.count;
    var box = new Int32Array(count * 4);
    for (var r = 0; r < count; r++) { box[r * 4] = W; box[r * 4 + 1] = H; box[r * 4 + 2] = -1; box[r * 4 + 3] = -1; }
    for (var y = 0; y < H; y++) {
      var row = y * W;
      for (var x = 0; x < W; x++) {
        var k = id[row + x] * 4;
        if (x < box[k]) box[k] = x;
        if (y < box[k + 1]) box[k + 1] = y;
        if (x > box[k + 2]) box[k + 2] = x;
        if (y > box[k + 3]) box[k + 3] = y;
      }
    }
    var res = { id: id, box: box, count: count };
    try { Object.defineProperty(art, '_regions', { value: res, enumerable: false, configurable: true }); } catch (e) {}
    return res;
  }

  function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

  var LineArt = window.LineArt = { loadPhoto: loadPhoto, makeArt: makeArt, traceArt: traceArt, drawLines: drawLines, regions: regions };
})();
