/* Color My Photo — app shell (screens, kid modes, print, save, autosave).
   Uses window.LineArt (lineart.js) and window.Coloring (coloring.js) per CONTRACT.md. */
(function () {
  'use strict';

  // ---------------------------------------------------------------- helpers
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const body = document.body;

  const store = {
    get(k, dflt) {
      try { const v = localStorage.getItem('cmp.' + k); return v == null ? dflt : JSON.parse(v); }
      catch (e) { return dflt; }
    },
    set(k, v) { try { localStorage.setItem('cmp.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };

  // Wait until the browser has actually painted (so overlays show before heavy sync work).
  function nextPaint() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(finish, 0)));
      setTimeout(finish, 120); // rAF doesn't run in background tabs
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), type || 'image/png', quality);
      } catch (e) { reject(e); }
    });
  }

  function debounce(fn, ms) {
    let t = 0;
    const d = function () { clearTimeout(t); t = setTimeout(fn, ms); };
    d.cancel = () => clearTimeout(t);
    return d;
  }

  function scaledCopy(src, maxSide, white) {
    const s = Math.min(1, maxSide / Math.max(src.width, src.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(src.width * s));
    c.height = Math.max(1, Math.round(src.height * s));
    const g = c.getContext('2d');
    if (white) { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }

  // Lines (transparent) on a white page.
  function linesOnWhite(lines) {
    const c = document.createElement('canvas');
    c.width = lines.width; c.height = lines.height;
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(lines, 0, 0);
    return c;
  }

  // ---------------------------------------------------------------- IndexedDB autosave
  // Blobs are stored as {buf, type} (ArrayBuffer) — sturdier on older Safari than raw Blobs.
  const DB_NAME = 'color-my-photo';
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        try {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => req.result.createObjectStore('saves');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
          req.onblocked = () => reject(new Error('blocked'));
        } catch (e) { reject(e); }
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }
  async function idbGet(key) {
    try {
      const d = await db();
      return await new Promise((resolve, reject) => {
        const r = d.transaction('saves', 'readonly').objectStore('saves').get(key);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => reject(r.error);
      });
    } catch (e) { console.warn('autosave read failed', e); return null; }
  }
  async function idbPut(key, val) {
    try {
      const d = await db();
      await new Promise((resolve, reject) => {
        const tx = d.transaction('saves', 'readwrite');
        tx.objectStore('saves').put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      return true;
    } catch (e) { console.warn('autosave write failed', e); return false; }
  }
  async function packBlob(b) { return b ? { buf: await b.arrayBuffer(), type: b.type || 'image/png' } : null; }
  function unpackBlob(p) { return p && p.buf ? new Blob([p.buf], { type: p.type || 'image/png' }) : null; }

  const saveKey = (kid) => 'save-' + kid;

  // ---------------------------------------------------------------- state
  const BIG_COLORS = [
    ['Red', '#e53935'], ['Orange', '#fb8c00'], ['Yellow', '#fdd835'], ['Lime', '#c0ca33'],
    ['Green', '#43a047'], ['Dark green', '#1b5e20'], ['Teal', '#00897b'], ['Sky blue', '#4fc3f7'],
    ['Blue', '#1e88e5'], ['Navy', '#283593'], ['Purple', '#8e24aa'], ['Lavender', '#b39ddb'],
    ['Hot pink', '#ec407a'], ['Light pink', '#f8bbd0'], ['Peach', '#ffccbc'],
    ['Skin 1', '#fde3cf'], ['Skin 2', '#f1c27d'], ['Skin 3', '#e0ac69'], ['Skin 4', '#c68642'],
    ['Skin 5', '#8d5524'], ['Skin 6', '#5a3825'],
    ['Brown', '#795548'], ['Gray', '#9e9e9e'], ['Black', '#212121'], ['White', '#ffffff'],
  ];
  const LITTLE_COLORS = [
    ['Red', '#e53935'], ['Orange', '#fb8c00'], ['Yellow', '#fdd835'], ['Green', '#43a047'],
    ['Blue', '#1e88e5'], ['Purple', '#8e24aa'], ['Pink', '#ff6fa8'], ['Peach', '#f1c27d'],
    ['Brown', '#795548'], ['Black', '#212121'],
  ];
  const DETAIL_NAMES = ['', 'Simple', 'A little', 'Medium', 'More', 'Lots'];
  const LITTLE_SIZE = 55;

  let kid = store.get('kid', 'big') === 'little' ? 'little' : 'big';
  const isLittle = () => kid === 'little';

  function defaultTools(k) {
    return k === 'little'
      ? { mode: 'fill', tool: 'marker', color: '#e53935', size: LITTLE_SIZE, stay: true }
      : { mode: 'fill', tool: 'marker', color: '#e53935', size: 30, stay: false };
  }
  function loadTools(k) {
    const t = Object.assign(defaultTools(k), store.get('tools.' + k, {}));
    if (k === 'little') {            // Little Kid rules are not optional
      t.stay = true;
      t.size = LITTLE_SIZE;
      if (t.tool !== 'marker' && t.tool !== 'eraser') t.tool = 'marker';
      if (!LITTLE_COLORS.some((c) => c[1] === t.color)) t.color = LITTLE_COLORS[0][1];
    }
    return t;
  }
  let tools = loadTools(kid);
  let lastBrush = tools.tool === 'eraser' ? 'marker' : tools.tool;

  // The picture being worked on.
  // { kid, photoCanvas, photoBlob, detail, thick, art, artDetail, lines, linesThick, board }
  let session = null;

  // ---------------------------------------------------------------- UI bits
  let toastTimer = 0;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2600);
  }

  function showBusy(text) {
    $('#busy-text').textContent = text || 'Drawing lines…';
    $('#busy').hidden = false;
  }
  function hideBusy() { $('#busy').hidden = true; }

  // Generic modal → Promise<value|null>
  let modalResolve = null;
  function showModal(opts) {
    const m = $('#modal');
    $('#modal-title').textContent = opts.title || '';
    const b = $('#modal-body');
    b.innerHTML = '';
    if (opts.body instanceof Node) b.appendChild(opts.body);
    else if (opts.body) b.textContent = opts.body;
    const a = $('#modal-actions');
    a.innerHTML = '';
    (opts.actions || []).forEach((act) => {
      const btn = document.createElement('button');
      btn.className = 'big-btn ' + (act.cls || '');
      btn.innerHTML = act.html || '';
      if (!act.html) btn.textContent = act.label;
      btn.addEventListener('click', () => closeModal(act.value));
      a.appendChild(btn);
    });
    m.hidden = false;
    return new Promise((resolve) => { modalResolve = resolve; });
  }
  function closeModal(value) {
    $('#modal').hidden = true;
    const r = modalResolve;
    modalResolve = null;
    if (r) r(value === undefined ? null : value);
  }
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(null); });

  // No page zoom / long-press menus outside inputs.
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('gesturechange', (e) => e.preventDefault());
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('input')) e.preventDefault();
  });
  let lastTouchEnd = 0;
  document.addEventListener('touchend', (e) => {   // iOS double-tap zoom guard (not on the stage)
    const now = Date.now();
    if (now - lastTouchEnd < 320 && !e.target.closest('#stage') && !e.target.closest('#preview-trace') && !e.target.closest('input')) e.preventDefault();
    lastTouchEnd = now;
  }, { passive: false });

  // ---------------------------------------------------------------- screens
  function setScreen(name) {
    body.dataset.screen = name;
    if (name !== 'make') body.classList.remove('trace-mode', 'trace-see', 'trace-fade');  // openMake() restores them
    if (name === 'home') refreshResume();
    if (name === 'make') requestAnimationFrame(fitPreview);
  }

  function setKid(k) {
    kid = k === 'little' ? 'little' : 'big';
    store.set('kid', kid);
    body.classList.toggle('kid-little', isLittle());
    body.classList.toggle('kid-big', !isLittle());
    $$('.who-btn').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.kid === kid)));
    tools = loadTools(kid);
    lastBrush = tools.tool === 'eraser' ? 'marker' : tools.tool;
    buildPalette();
    refreshResume();
  }

  // ---------------------------------------------------------------- HOME
  $$('.who-btn').forEach((b) => b.addEventListener('click', () => setKid(b.dataset.kid)));

  ['#file-camera', '#file-pick'].forEach((sel) => {
    const input = $(sel);
    input.addEventListener('change', () => {
      const f = input.files && input.files[0];
      input.value = '';           // so the same photo can be picked again
      if (f) onPhoto(f);
    });
  });

  let resumeThumbUrl = '';
  async function refreshResume() {
    const k = kid;
    const rec = await idbGet(saveKey(k));
    if (k !== kid) return;
    const btn = $('#resume');
    if (!rec || !(rec.photo || rec.blank)) { btn.hidden = true; return; }
    const thumb = unpackBlob(rec.thumb) || unpackBlob(rec.photo);
    if (resumeThumbUrl) URL.revokeObjectURL(resumeThumbUrl);
    resumeThumbUrl = thumb ? URL.createObjectURL(thumb) : '';
    $('#resume-thumb').src = resumeThumbUrl;
    $('#resume-thumb').hidden = !thumb;
    btn.hidden = false;
  }

  $('#resume').addEventListener('click', resume);

  function needEngines(blankOnly) {
    if (!window.Coloring || (!blankOnly && !window.LineArt)) {
      toast('The coloring parts did not load. Try reloading the page.');
      return false;
    }
    return true;
  }

  async function onPhoto(file) {
    if (!needEngines()) return;
    showBusy('Opening your photo…');
    await nextPaint();
    let photoCanvas, photoBlob;
    try {
      photoCanvas = await window.LineArt.loadPhoto(file);
      photoBlob = await canvasToBlob(photoCanvas, 'image/png');
    } catch (e) {
      console.error(e);
      hideBusy();
      toast(isLittle() ? '🙈 Oops! Try another picture.' : "Hmm, that picture didn't open. Try another one!");
      return;
    }
    const big = store.get('make', { detail: 3, thick: 2 });
    session = {
      kid,
      photoCanvas,
      photoBlob,
      detail: isLittle() ? 1 : clampInt(big.detail, 1, 5, 3),
      thick: isLittle() ? 3 : clampInt(big.thick, 1, 3, 2),
      lineMode: 'auto',               // 'auto' (makeArt) or 'trace' (traceArt from her own lines)
      strokes: [],                    // traced lines: [{ p: [[x, y], …] }], x/y in 0..1 of the photo
      strokesVer: 0,
    };
    if (isLittle()) {
      tools.mode = 'fill';            // Little Kid: Fill is the default on a photo page
      await startColoring({ fresh: true });
    } else {
      hideBusy();
      openMake();
    }
  }

  async function resume() {
    if (!needEngines()) return;
    const k = kid;
    showBusy('Getting your picture…');
    await nextPaint();
    const rec = await idbGet(saveKey(k));
    if (rec && rec.blank) {
      session = blankSession(k, rec.W, rec.H);
      await startColoring({ fresh: false, paint: unpackBlob(rec.paint) });
      return;
    }
    const photoBlob = rec && unpackBlob(rec.photo);
    if (!photoBlob) { hideBusy(); toast('No saved picture yet.'); refreshResume(); return; }
    try {
      const photoCanvas = await window.LineArt.loadPhoto(photoBlob);
      session = {
        kid: k,
        photoCanvas,
        photoBlob,
        detail: k === 'little' ? 1 : clampInt(rec.detail, 1, 5, 3),
        thick: k === 'little' ? 3 : clampInt(rec.thick, 1, 3, 2),
        lineMode: rec.lineMode === 'trace' && Array.isArray(rec.strokes) ? 'trace' : 'auto',
        strokes: Array.isArray(rec.strokes) ? rec.strokes : [],
        strokesVer: 0,
      };
      await startColoring({ fresh: false, paint: unpackBlob(rec.paint) });
    } catch (e) {
      console.error(e);
      hideBusy();
      toast("Sorry — that picture couldn't be opened.");
    }
  }

  // ---------------------------------------------------------------- BLANK PAGE (no photo)
  // A white page with only a frame: one region covering everything, so the board works as usual.
  function blankSession(k, W, H) {
    if (!(W > 0 && H > 0)) {
      const wide = window.innerWidth > window.innerHeight;
      W = wide ? 1650 : 1275;
      H = wide ? 1275 : 1650;
    }
    const lines = document.createElement('canvas');
    lines.width = W; lines.height = H;
    const g = lines.getContext('2d');
    const fw = 10;                    // frame line width (px at 1650 long side)
    g.strokeStyle = '#1d1d1f';
    g.lineWidth = fw;
    g.strokeRect(fw / 2, fw / 2, W - fw, H - fw);
    return {
      kid: k,
      blank: true,
      detail: 0,
      thick: 0,
      art: { W, H },
      lines,
      regions: { id: new Int32Array(W * H), box: Int32Array.from([0, 0, W - 1, H - 1]), count: 1 },
    };
  }

  async function onBlankPage() {
    if (!needEngines(true)) return;
    session = blankSession(kid);
    tools.mode = 'draw';              // a tap-fill would flood the whole page
    if (tools.tool === 'eraser') tools.tool = lastBrush || 'marker';
    await startColoring({ fresh: true });
  }
  $('#blank-page').addEventListener('click', onBlankPage);

  function clampInt(v, lo, hi, dflt) {
    v = parseInt(v, 10);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
  }

  // Picks the art for the active choice (Auto = makeArt by detail, Trace = traceArt from her
  // strokes), caching each, and the lines for it at the current thickness.
  const linesCache = new WeakMap();   // art → { thick, canvas }
  function ensureArt(s) {
    if (s.blank) return;              // blank page: lines + regions are made by blankSession()
    let art;
    if (s.lineMode === 'trace') {
      if (!s.traceArt || s.traceArtVer !== s.strokesVer) {
        s.traceArt = window.LineArt.traceArt(s.photoCanvas, s.strokes || []);
        s.traceArtVer = s.strokesVer;
      }
      art = s.traceArt;
    } else {
      if (!s.autoArt || s.autoArtDetail !== s.detail) {
        s.autoArt = window.LineArt.makeArt(s.photoCanvas, s.detail);
        s.autoArtDetail = s.detail;
      }
      art = s.autoArt;
    }
    let c = linesCache.get(art);
    if (!c || c.thick !== s.thick) {
      c = { thick: s.thick, canvas: window.LineArt.drawLines(art, s.thick) };
      linesCache.set(art, c);
    }
    s.art = art;
    s.lines = c.canvas;
    s.linesThick = s.thick;
  }

  // ---------------------------------------------------------------- MAKE PAGE (Big Kid)
  let previewSeq = 0;

  function openMake() {
    const s = session;
    $('#detail').value = s.detail;
    $('#detail-out').textContent = DETAIL_NAMES[s.detail];
    $$('#thick-seg button').forEach((b) => b.setAttribute('aria-checked', String(+b.dataset.thick === s.thick)));
    setCompare(false);
    setTraceSee(false);
    setTraceFade(false);
    const pc = $('#preview-photo');
    pc.width = s.photoCanvas.width;
    pc.height = s.photoCanvas.height;
    pc.getContext('2d').drawImage(s.photoCanvas, 0, 0);
    const lc = $('#preview-lines');
    lc.width = s.photoCanvas.width; lc.height = s.photoCanvas.height;
    lc.getContext('2d').clearRect(0, 0, lc.width, lc.height);
    setScreen('make');
    setLineMode(s.lineMode || 'auto');   // also renders the preview
    fitPreview();
  }

  async function renderPreview() {
    const s = session;
    if (!s) return;
    const my = ++previewSeq;
    const trace = s.lineMode === 'trace';
    if (trace && !traceSee) { $('#preview-busy').hidden = true; return; }   // page is built when she looks
    if (!trace) {                       // auto art can take a moment; tracing is fast (no overlay flash)
      $('#preview-busy').hidden = false;
      await nextPaint();
      if (my !== previewSeq || s !== session) return;
    }
    try {
      ensureArt(s);
    } catch (e) {
      console.error(e);
      $('#preview-busy').hidden = true;
      toast('Something went wrong drawing the lines.');
      return;
    }
    if (my !== previewSeq || s !== session) return;
    const lc = $('#preview-lines');
    if (lc.width !== s.lines.width || lc.height !== s.lines.height) {
      lc.width = s.lines.width; lc.height = s.lines.height;
    }
    const g = lc.getContext('2d');
    g.clearRect(0, 0, lc.width, lc.height);
    g.drawImage(s.lines, 0, 0);
    fitPreview();
    $('#preview-busy').hidden = true;
  }
  const renderPreviewSoon = debounce(renderPreview, 350);

  function fitPreview() {
    if (!session || body.dataset.screen !== 'make') return;
    const wrap = $('#preview-wrap');
    const r = wrap.getBoundingClientRect();
    const W = session.art ? session.art.W : session.photoCanvas.width;
    const H = session.art ? session.art.H : session.photoCanvas.height;
    if (!r.width || !r.height) return;
    const sc = Math.min(r.width / W, r.height / H);
    const p = $('#preview');
    const w = Math.floor(W * sc), h = Math.floor(H * sc);
    p.style.width = w + 'px';
    p.style.height = h + 'px';
    // tracing layer: sharp at the screen's pixel density
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const tc = $('#preview-trace');
    const tw = Math.max(1, Math.round(w * dpr)), th = Math.max(1, Math.round(h * dpr));
    if (tc.width !== tw || tc.height !== th) { tc.width = tw; tc.height = th; }
    drawTrace();
  }

  // ---------------------------------------------------------------- TRACE MY OWN LINES (Big Kid)
  let traceSee = false;
  let curStroke = null, curPointer = null;
  const traceCv = $('#preview-trace');
  const TRACE_COLOR = '#e8175d';
  const TRACE_MIN_STEP = 0.004;       // skip points closer than 0.4 % of the photo width

  function setLineMode(m) {
    if (!session) return;
    session.lineMode = m === 'trace' ? 'trace' : 'auto';
    const trace = session.lineMode === 'trace';
    body.classList.toggle('trace-mode', trace);
    $$('#linemode-seg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.linemode === session.lineMode)));
    setCompare(false);
    updateTraceButtons();
    fitPreview();
    renderPreview();
  }
  $$('#linemode-seg button').forEach((b) => b.addEventListener('click', () => setLineMode(b.dataset.linemode)));

  function setTraceSee(on) {
    traceSee = !!on;
    body.classList.toggle('trace-see', traceSee);
    $('#trace-see').setAttribute('aria-pressed', String(traceSee));
    if (traceSee) renderPreview();
  }
  function setTraceFade(on) {
    body.classList.toggle('trace-fade', !!on);
    $('#trace-fade').setAttribute('aria-pressed', String(!!on));
  }
  $('#trace-see').addEventListener('click', () => setTraceSee(!traceSee));
  $('#trace-fade').addEventListener('click', () => setTraceFade(!body.classList.contains('trace-fade')));

  function updateTraceButtons() {
    const n = session && session.strokes ? session.strokes.length : 0;
    $('#trace-undo').disabled = n === 0;
    $('#trace-clear').disabled = n === 0;
  }

  // Bold lines with a white halo so they show on any photo.
  function drawTrace() {
    const c = traceCv;
    const g = c.getContext('2d');
    g.clearRect(0, 0, c.width, c.height);
    if (!session || !session.strokes) return;
    const lw = Math.max(3 * Math.min(2, window.devicePixelRatio || 1), c.width / 120);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const all = curStroke ? session.strokes.concat([curStroke]) : session.strokes;
    for (const pass of [0, 1]) {        // all halos first, then all colour, so crossings stay clean
      g.strokeStyle = pass ? TRACE_COLOR : '#fff';
      g.lineWidth = pass ? lw : lw * 2.3;
      for (const st of all) {
        const p = st.p;
        if (!p || !p.length) continue;
        g.beginPath();
        g.moveTo(p[0][0] * c.width, p[0][1] * c.height);
        if (p.length === 1) g.lineTo(p[0][0] * c.width + 0.1, p[0][1] * c.height);
        for (let i = 1; i < p.length; i++) g.lineTo(p[i][0] * c.width, p[i][1] * c.height);
        g.stroke();
      }
    }
  }

  function tracePoint(e, r) {
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    return [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
  }

  traceCv.addEventListener('pointerdown', (e) => {
    if (!session || session.lineMode !== 'trace') return;
    if (curStroke) return;                          // one line at a time (also ignores a palm while a pen draws)
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { traceCv.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    curPointer = e.pointerId;
    curStroke = { p: [tracePoint(e, traceCv.getBoundingClientRect())] };
    drawTrace();
  });
  traceCv.addEventListener('pointermove', (e) => {
    if (!curStroke || e.pointerId !== curPointer) return;
    const r = traceCv.getBoundingClientRect();
    const aspect = r.height / r.width;               // y fractions → width units
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    let added = false;
    for (const ev of (evs.length ? evs : [e])) {
      const q = tracePoint(ev, r);
      const l = curStroke.p[curStroke.p.length - 1];
      if (Math.hypot(q[0] - l[0], (q[1] - l[1]) * aspect) >= TRACE_MIN_STEP) { curStroke.p.push(q); added = true; }
    }
    if (added) drawTrace();
  });
  function endStroke(e) {
    if (!curStroke || e.pointerId !== curPointer) return;
    const st = curStroke;
    curStroke = null;
    curPointer = null;
    if (st.p.length >= 2 && session) {               // a dot closes nothing
      session.strokes.push(st);
      session.strokesVer++;
      rebuildTraceSoon();
    }
    drawTrace();
    updateTraceButtons();
  }
  traceCv.addEventListener('pointerup', endStroke);
  traceCv.addEventListener('pointercancel', endStroke);

  const rebuildTraceSoon = debounce(() => {
    if (session && session.lineMode === 'trace' && traceSee && body.dataset.screen === 'make') renderPreview();
  }, 250);

  $('#trace-undo').addEventListener('click', () => {
    if (!session || !session.strokes.length) return;
    session.strokes.pop();
    session.strokesVer++;
    drawTrace();
    updateTraceButtons();
    rebuildTraceSoon();
  });
  $('#trace-clear').addEventListener('click', async () => {
    if (!session || !session.strokes.length) return;
    const yes = await showModal({
      title: 'Clear all your lines?',
      body: 'Every line you traced on this photo will be gone.',
      actions: [
        { label: 'No, keep them', cls: 'btn-no', value: false },
        { label: 'Yes, clear', cls: 'btn-yes', value: true },
      ],
    });
    if (!yes || !session) return;
    session.strokes = [];
    session.strokesVer++;
    drawTrace();
    updateTraceButtons();
    rebuildTraceSoon();
  });

  function setCompare(on) {
    body.classList.toggle('compare', on);
    $('#compare').setAttribute('aria-pressed', String(on));
  }
  $('#compare').addEventListener('click', () => setCompare(!body.classList.contains('compare')));

  $('#detail').addEventListener('input', () => {
    if (!session) return;
    session.detail = clampInt($('#detail').value, 1, 5, 3);
    $('#detail-out').textContent = DETAIL_NAMES[session.detail];
    store.set('make', { detail: session.detail, thick: session.thick });
    renderPreviewSoon();
  });
  $('#detail').addEventListener('change', () => { renderPreviewSoon.cancel(); renderPreview(); });

  $$('#thick-seg button').forEach((b) => b.addEventListener('click', () => {
    if (!session) return;
    session.thick = +b.dataset.thick;
    $$('#thick-seg button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    store.set('make', { detail: session.detail, thick: session.thick });
    renderPreview();
  }));

  $('#make-back').addEventListener('click', () => { session = null; setScreen('home'); });

  $('#make-print').addEventListener('click', async () => {
    if (!session) return;
    try { ensureArt(session); } catch (e) { toast('Something went wrong drawing the lines.'); return; }
    printCanvas(linesOnWhite(session.lines));
  });

  $('#make-color').addEventListener('click', () => {
    if (!session) return;
    startColoring({ fresh: true });
  });

  // ---------------------------------------------------------------- COLOR SCREEN
  async function startColoring(opts) {
    const s = session;
    showBusy(s.blank ? 'Getting your page…' : 'Drawing lines…');
    await nextPaint();
    try {
      ensureArt(s);
      const regions = s.blank ? s.regions : window.LineArt.regions(s.art);
      setScreen('color');
      await nextPaint();                       // stage needs its size before the board builds
      const stage = $('#stage');
      if (s.board) { try { s.board.destroy(); } catch (e) { /* */ } }
      stage.innerHTML = '';
      body.classList.toggle('blank-page', !!s.blank);
      s.board = window.Coloring.create(stage, { W: s.art.W, H: s.art.H, linesCanvas: s.lines, regions });
      applyTools();
      if (opts.paint) {
        try { await s.board.loadPaint(opts.paint); } catch (e) { console.warn('paint restore failed', e); }
      }
      s.board.on('change', onBoardChange);
      updateUndo();
      hideBusy();
      if (opts.fresh) saveSession(s);          // so "Keep coloring" exists right away
    } catch (e) {
      console.error(e);
      hideBusy();
      toast(isLittle() ? '🙈 Oops!' : 'Something went wrong making your page. Try again!');
      setScreen('home');
    }
  }

  function board() { return session && session.board; }

  function applyTools() {
    const b = board();
    if (isLittle()) { tools.stay = true; tools.size = LITTLE_SIZE; }
    if (session && session.blank) tools.stay = false;   // no lines to stay inside on a blank page
    if (b) {
      b.setMode(tools.mode);
      b.setTool(tools.tool);
      b.setColor(tools.color);
      b.setSize(tools.size);
      b.setStayInLines(!!tools.stay);
    }
    store.set('tools.' + kid, tools);
    body.classList.toggle('mode-draw', tools.mode === 'draw');
    $$('.mode-seg button').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.mode === tools.mode)));
    $$('.tool-seg button').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.tool === tools.tool)));
    $$('#palette .blob').forEach((x) => x.setAttribute('aria-checked', String(tools.tool !== 'eraser' && x.dataset.color === tools.color)));
    const custom = $('#palette .blob.custom');
    if (custom) {
      const isCustom = !(isLittle() ? LITTLE_COLORS : BIG_COLORS).some((c) => c[1] === tools.color);
      custom.setAttribute('aria-checked', String(isCustom && tools.tool !== 'eraser'));
      if (isCustom) custom.style.setProperty('--c', tools.color);
    }
    $('#size').value = tools.size;
    $('#stay-lines').setAttribute('aria-pressed', String(!!tools.stay));
    updateSizeDot();
  }

  function updateSizeDot() {
    const d = $('#size-dot');
    const px = Math.round(3 + (tools.size / 100) * 43);
    d.style.width = d.style.height = px + 'px';
    d.style.background = tools.tool === 'eraser' ? '#fff' : tools.color;
  }

  function buildPalette() {
    const p = $('#palette');
    p.innerHTML = '';
    const list = isLittle() ? LITTLE_COLORS : BIG_COLORS;
    list.forEach(([name, hex]) => {
      const b = document.createElement('button');
      b.className = 'blob';
      b.setAttribute('role', 'radio');
      b.dataset.color = hex;
      b.title = name;
      b.setAttribute('aria-label', name);
      b.style.setProperty('--c', hex);
      b.addEventListener('click', () => pickColor(hex));
      p.appendChild(b);
    });
    if (!isLittle()) {
      const wrap = document.createElement('label');
      wrap.className = 'blob custom';
      wrap.title = 'Make your own colour';
      wrap.setAttribute('role', 'radio');
      const inp = document.createElement('input');
      inp.type = 'color';
      inp.value = /^#[0-9a-f]{6}$/i.test(tools.color) ? tools.color : '#ff8800';
      inp.setAttribute('aria-label', 'Make your own colour');
      inp.addEventListener('input', () => pickColor(inp.value));
      wrap.appendChild(inp);
      p.appendChild(wrap);
    }
    applyTools();
  }

  function pickColor(hex) {
    tools.color = hex;
    if (tools.tool === 'eraser') tools.tool = lastBrush || 'marker';
    applyTools();
  }

  $$('.mode-seg button').forEach((b) => b.addEventListener('click', () => {
    tools.mode = b.dataset.mode;
    applyTools();
  }));
  $$('.tool-seg button').forEach((b) => b.addEventListener('click', () => {
    tools.tool = b.dataset.tool;
    if (tools.tool !== 'eraser') lastBrush = tools.tool;
    applyTools();
  }));
  $('#size').addEventListener('input', () => {
    tools.size = clampInt($('#size').value, 1, 100, 30);
    applyTools();
  });
  $('#stay-lines').addEventListener('click', () => {
    tools.stay = !tools.stay;
    applyTools();
    toast(tools.stay ? '🎯 Stay in lines is ON' : 'Stay in lines is off', 1400);
  });

  function updateUndo() {
    const b = board();
    $('#c-undo').disabled = !(b && b.canUndo());
    $('#c-redo').disabled = !(b && b.canRedo());
  }

  // Where the last finger/pen touched the stage (for the Little Kid sparkle)
  let lastTap = { x: 0, y: 0, t: 0 };
  let buttonAction = false;
  const stageEl = $('#stage');
  ['pointerdown', 'pointerup'].forEach((ev) => stageEl.addEventListener(ev, (e) => {
    const r = $('#sparkles').getBoundingClientRect();
    lastTap = { x: e.clientX - r.left, y: e.clientY - r.top, t: performance.now() };
  }, true));

  function onBoardChange() {
    updateUndo();
    scheduleSave();
    const fromButton = buttonAction;
    buttonAction = false;
    if (isLittle() && tools.mode === 'fill' && !fromButton && performance.now() - lastTap.t < 900) {
      sparkle(lastTap.x, lastTap.y, tools.tool === 'eraser' ? '#bbb' : tools.color);
    }
  }

  const SPARKS = ['✨', '⭐', '🌟', '💖', '✨', '💫', '⭐'];
  function sparkle(x, y, color) {
    const box = $('#sparkles');
    const ring = document.createElement('div');
    ring.className = 'pop-ring';
    ring.style.left = x + 'px'; ring.style.top = y + 'px';
    ring.style.setProperty('--c', color);
    box.appendChild(ring);
    const n = 7;
    for (let i = 0; i < n; i++) {
      const s = document.createElement('div');
      s.className = 'spark';
      s.textContent = SPARKS[i % SPARKS.length];
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.5;
      const dist = 60 + Math.random() * 50;
      s.style.left = x + 'px'; s.style.top = y + 'px';
      s.style.setProperty('--dx', Math.cos(a) * dist + 'px');
      s.style.setProperty('--dy', Math.sin(a) * dist + 'px');
      s.style.setProperty('--rot', (Math.random() * 180 - 90) + 'deg');
      s.style.fontSize = (22 + Math.random() * 16) + 'px';
      box.appendChild(s);
    }
    setTimeout(() => { box.innerHTML = ''; }, 900);
  }

  $('#c-undo').addEventListener('click', () => { const b = board(); if (b && b.canUndo()) { buttonAction = true; b.undo(); updateUndo(); } });
  $('#c-redo').addEventListener('click', () => { const b = board(); if (b && b.canRedo()) { buttonAction = true; b.redo(); updateUndo(); } });
  $('#c-fit').addEventListener('click', () => { const b = board(); if (b) b.fitView(); });

  // Clear: Big Kid → confirm; Little Kid → press and hold.
  const clearBtn = $('#c-clear');
  clearBtn.addEventListener('click', async () => {
    if (isLittle()) return;
    const yes = await showModal({
      title: 'Start over?',
      body: 'This wipes all your coloring off the page. (Undo can bring it back.)',
      actions: [
        { label: 'No, keep it', cls: 'btn-no', value: false },
        { label: 'Yes, clear it', cls: 'btn-yes', value: true },
      ],
    });
    if (yes && board()) { buttonAction = true; board().clear(); updateUndo(); }
  });
  const HOLD_MS = 1300;
  let holdRaf = 0, holdTimer = 0, holdStart = 0;
  function holdStop() {
    cancelAnimationFrame(holdRaf);
    clearTimeout(holdTimer);
    holdRaf = 0; holdTimer = 0;
    clearBtn.classList.remove('holding');
    clearBtn.style.setProperty('--p', 0);
  }
  clearBtn.addEventListener('pointerdown', (e) => {
    if (!isLittle()) return;
    e.preventDefault();
    try { clearBtn.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    clearBtn.classList.add('holding');
    holdStart = performance.now();
    const tick = () => {          // the filling ring (visual only)
      clearBtn.style.setProperty('--p', Math.min(1, (performance.now() - holdStart) / HOLD_MS));
      holdRaf = requestAnimationFrame(tick);
    };
    holdRaf = requestAnimationFrame(tick);
    holdTimer = setTimeout(() => {  // the timer decides, so it works even if frames are throttled
      holdStop();
      if (board()) { buttonAction = true; board().clear(); updateUndo(); }
      const r = $('#sparkles').getBoundingClientRect();
      sparkle(r.width / 2, r.height / 2, '#ffd23b');
    }, HOLD_MS);
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => clearBtn.addEventListener(ev, () => { if (holdTimer) holdStop(); }));

  $('#c-home').addEventListener('click', goHome);

  async function goHome() {
    const s = session;
    session = null;
    setScreen('home');
    if (s && s.board) {
      saveSoon.cancel();
      await saveSession(s);
      try { s.board.destroy(); } catch (e) { /* */ }
      $('#stage').innerHTML = '';
      refreshResume();
    }
  }

  // ---------------------------------------------------------------- autosave
  let saving = null;
  async function saveSession(s) {
    if (!s || !s.board) return;
    if (saving) { await saving.catch(() => {}); }
    saving = (async () => {
      let paint = null, thumb = null;
      try { paint = await s.board.paintBlob(); } catch (e) { console.warn('paintBlob failed', e); }
      try { thumb = await canvasToBlob(scaledCopy(s.board.composite(), 240, true), 'image/jpeg', 0.75); } catch (e) { /* */ }
      const rec = {
        v: 1,
        kid: s.kid,
        photo: s.blank ? null : await packBlob(s.photoBlob),
        blank: !!s.blank,
        lineMode: s.lineMode === 'trace' ? 'trace' : 'auto',
        strokes: s.lineMode === 'trace' ? (s.strokes || []) : (s.strokes && s.strokes.length ? s.strokes : undefined),
        W: s.art.W,
        H: s.art.H,
        detail: s.detail,
        thick: s.thick,
        mode: tools.mode,
        paint: await packBlob(paint),
        thumb: await packBlob(thumb),
        savedAt: Date.now(),
      };
      await idbPut(saveKey(s.kid), rec);
    })();
    try { await saving; } catch (e) { console.warn('save failed', e); }
    saving = null;
  }
  const saveSoon = debounce(() => { if (session) saveSession(session); }, 900);
  function scheduleSave() { saveSoon(); }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && session && session.board) { saveSoon.cancel(); saveSession(session); }
  });
  window.addEventListener('pagehide', () => { if (session && session.board) saveSession(session); });

  // ---------------------------------------------------------------- PRINT
  let printUrl = '';
  async function printCanvas(canvas) {
    if (typeof window.print !== 'function') { toast("Printing isn't available here. Try 💾 Save instead."); return; }
    const landscape = canvas.width > canvas.height;
    $('#page-style').textContent = '@page { size: ' + (landscape ? 'landscape' : 'portrait') + '; margin: 0.4in; }';
    body.classList.toggle('print-landscape', landscape);
    body.classList.toggle('print-portrait', !landscape);
    try {
      const blob = await canvasToBlob(canvas, 'image/png');
      if (printUrl) URL.revokeObjectURL(printUrl);
      printUrl = URL.createObjectURL(blob);
      const img = $('#print-img');
      img.src = printUrl;
      if (img.decode) await img.decode().catch(() => {});
      await nextPaint();
      window.print();
    } catch (e) {
      console.error(e);
      toast('Printing did not work. Try 💾 Save instead.');
    }
  }

  $('#c-print').addEventListener('click', async () => {
    const s = session;
    if (!s || !s.board) return;
    if (s.blank) { printCanvas(s.board.composite()); return; }
    const blank = linesOnWhite(s.lines);
    const colored = s.board.composite();
    const wrap = document.createElement('div');
    wrap.className = 'print-choices';
    const choice = (value, canvas, label) => {
      const b = document.createElement('button');
      b.className = 'print-choice';
      const img = document.createElement('img');
      img.src = scaledCopy(canvas, 360, true).toDataURL('image/jpeg', 0.8);
      img.alt = label;
      const l = document.createElement('span');
      l.className = 'lbl';
      l.textContent = label;
      b.append(img, l);
      b.addEventListener('click', () => closeModal(value));
      return b;
    };
    wrap.append(
      choice('blank', blank, 'Blank page for real crayons'),
      choice('colored', colored, 'My colored picture')
    );
    const pick = await showModal({
      title: isLittle() ? '🖨️' : 'What should we print?',
      body: wrap,
      actions: [{ html: isLittle() ? '<span class="ico">❌</span>' : 'Cancel', cls: 'btn-no', value: null }],
    });
    if (pick === 'blank') printCanvas(blank);
    else if (pick === 'colored') printCanvas(colored);
  });

  // ---------------------------------------------------------------- SAVE PNG
  $('#c-save').addEventListener('click', async () => {
    const b = board();
    if (!b) return;
    let blob;
    try { blob = await canvasToBlob(b.composite(), 'image/png'); }
    catch (e) { toast('Could not save, sorry!'); return; }
    const d = new Date();
    const name = 'my-coloring-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0') + '-' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + '.png';
    try {
      const file = new File([blob], name, { type: 'image/png' });
      if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'My coloring page' });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;       // she closed the share sheet
      console.warn('share failed, downloading instead', e);
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Saved! 🎉');
  });

  // ---------------------------------------------------------------- resize
  const onResize = debounce(() => {
    fitPreview();
    const b = board();
    if (b) { try { b.resize(); } catch (e) { /* */ } }
  }, 120);
  if (window.ResizeObserver) {
    new ResizeObserver(onResize).observe($('#stage'));
    new ResizeObserver(onResize).observe($('#preview-wrap'));
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);

  // ---------------------------------------------------------------- start
  setKid(kid);
  setScreen('home');

  if ('serviceWorker' in navigator && !window.CMP_DEV) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw failed', e));
    });
  }

  // small hook for testing / the hub
  window.ColorApp = {
    get session() { return session; },
    get tools() { return tools; },
    get kid() { return kid; },
    setKid, goHome, saveNow: () => saveSession(session), refreshResume,
  };
})();
