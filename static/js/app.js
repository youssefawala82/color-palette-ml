(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const root = document.documentElement;
  const stage = $('stage'), picture = $('picture'), photo = $('photo'), mask = $('mask');
  const bands = $('bands'), pending = $('pending'), pendingText = $('pendingText'), retry = $('retry');
  const flight = $('flight'), cube = $('cube'), turn = $('turn'), grouped = $('grouped');
  const fileInput = $('fileInput'), fileError = $('fileError'), status = $('status'), drop = $('drop');

  const MAX_UPLOAD = 10 * 1024 * 1024;  // same limit as app.py
  const MAX_SIDE = 1600;                // larger pictures are shrunk before upload
  const WORK_SIDE = 400;                // same working size as app.py
  const SERVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp']);
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  // Palettes for the samples, precomputed with extract_palette() so the page
  // has something to show before the server is asked for anything.
  const SAMPLES = {
    flower: { alt: 'Sample picture: an orange dahlia against dark leaves', colors: [['#08271E', 39.77], ['#034849', 35.44], ['#E2AC73', 10.83], ['#CD7F43', 9.06], ['#A63712', 4.9]] },
    coffee: { alt: 'Sample picture: espresso in a red cup on a wooden table', colors: [['#9D3314', 28.49], ['#B86636', 26.78], ['#310C06', 20], ['#D4945E', 17.04], ['#EFD5BB', 7.69]] },
    china: { alt: 'Sample picture: a pagoda above a lake', colors: [['#E8EFF9', 26.35], ['#5D553B', 20.72], ['#221E16', 20.41], ['#C0CDD9', 20.38], ['#958A76', 12.13]] },
  };

  let colors = [];        // [{ hex, rgb, percentage }]
  let pixels = null;      // { w, h, data, labels } at working size
  let points = [];        // sampled pixels for the cube
  let job = 0;            // increases with every new picture, so late replies are ignored
  let request = null;     // AbortController of the running upload
  let lastFile = null;
  let objectUrl = null;
  let motion = null;
  let pinned = -1;        // color highlighted by a tap

  /* ---------- Color helpers ---------- */
  const toRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

  function toHsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
    if (!d) return [0, 0, Math.round(l * 100)];
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [Math.round(h * 60) % 360, Math.round(s * 100), Math.round(l * 100)];
  }

  // Black or white, whichever reads better. One of them always passes 4.5:1.
  function inkOn(rgb) {
    const [r, g, b] = rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b > .179 ? '#000' : '#fff';
  }

  function nameOf(rgb) {
    const [h, , l] = toHsl(rgb);
    const chroma = Math.max(...rgb) - Math.min(...rgb);
    if (l < 5) return 'Black';
    if (l > 96) return 'White';
    const depth = l < 12 ? 'Very dark' : l < 36 ? 'Dark' : l > 86 ? 'Very light' : l > 68 ? 'Light' : '';
    let hue;
    if (chroma < 14) hue = 'grey';
    else if (h < 18 || h >= 345) hue = l > 72 ? 'pink' : 'red';
    else if (h < 45) hue = l > 55 && chroma < 100 ? 'beige' : l < 42 || chroma < 70 ? 'brown' : 'orange';
    else if (h < 68) hue = l < 42 ? 'olive' : 'yellow';
    else if (h < 160) hue = 'green';
    else if (h < 195) hue = 'teal';
    else if (h < 255) hue = 'blue';
    else if (h < 290) hue = 'purple';
    else hue = l > 60 ? 'pink' : 'magenta';
    const text = `${depth} ${hue}`.trim();
    return text[0].toUpperCase() + text.slice(1);
  }

  const format = () => document.querySelector('input[name=format]:checked').value;
  function write(color, i, kind) {
    if (kind === 'rgb') return `rgb(${color.rgb.join(', ')})`;
    if (kind === 'hsl') { const [h, s, l] = toHsl(color.rgb); return `hsl(${h}, ${s}%, ${l}%)`; }
    if (kind === 'css') return `--color-${i + 1}: ${color.hex};`;
    return color.hex;
  }

  /* ---------- Reading the picture ---------- */
  function fit(w, h, side) {
    const k = Math.min(1, side / Math.max(w, h));
    return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
  }

  function draw(image, side) {
    const [w, h] = fit(image.naturalWidth, image.naturalHeight, side);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: side === WORK_SIDE });
    ctx.fillStyle = '#fff';               // app.py also puts transparency on white
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, w, h);
    return canvas;
  }

  // Large photos cost the server a lot of memory and take long to send, and it
  // only ever looks at 400 x 400 pixels, so shrink them here first.
  async function prepare(file, image) {
    const small = Math.max(image.naturalWidth, image.naturalHeight) <= MAX_SIDE;
    if (small && file.size <= MAX_UPLOAD && SERVER_TYPES.has(file.type)) return file;
    return new Promise((resolve, reject) => draw(image, MAX_SIDE).toBlob(
      blob => blob ? resolve(blob) : reject(new Error('This picture could not be read. Try another one.')), 'image/jpeg', .93));
  }

  // Give every pixel to its nearest palette color, as the model does.
  function group() {
    const canvas = draw(photo, WORK_SIDE), w = canvas.width, h = canvas.height;
    const data = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    const labels = new Uint8Array(w * h);
    for (let p = 0; p < labels.length; p++) {
      let best = Infinity;
      for (let c = 0; c < colors.length; c++) {
        const [r, g, b] = colors[c].rgb;
        const d = (data[p * 4] - r) ** 2 + (data[p * 4 + 1] - g) ** 2 + (data[p * 4 + 2] - b) ** 2;
        if (d < best) { best = d; labels[p] = c; }
      }
    }
    pixels = { w, h, data, labels };
    points = [];
    const step = Math.max(1, labels.length / 2200);
    for (let i = 0; i < labels.length; i += step) {
      // Jitter avoids sampling the same columns on every row.
      const p = Math.min(labels.length - 1, Math.floor(i + Math.random() * step));
      points.push({ rgb: [data[p * 4], data[p * 4 + 1], data[p * 4 + 2]], label: labels[p] });
    }
  }

  /* ---------- Highlight: where a color sits in the picture ---------- */
  function highlight(index) {
    if (index < 0 || !pixels || motion) { mask.classList.remove('on'); return; }
    const { w, h, labels } = pixels;
    mask.width = w; mask.height = h;
    const ctx = mask.getContext('2d'), out = ctx.createImageData(w, h);
    const ground = getComputedStyle(root).getPropertyValue('--ground').trim();
    const g = ground.length === 4 ? [...ground.slice(1)].map(c => parseInt(c + c, 16)) : toRgb(ground);
    for (let p = 0; p < labels.length; p++) {
      if (labels[p] === index) continue;
      out.data[p * 4] = g[0]; out.data[p * 4 + 1] = g[1]; out.data[p * 4 + 2] = g[2]; out.data[p * 4 + 3] = 236;
    }
    ctx.putImageData(out, 0, 0);
    mask.classList.add('on');
  }

  /* ---------- Palette ---------- */
  function buildBands() {
    bands.replaceChildren(...colors.map((color, i) => {
      const li = document.createElement('li');
      li.style.setProperty('--share', Math.max(color.percentage, .1));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'band';
      button.style.setProperty('--c', color.hex);
      button.style.setProperty('--on', inkOn(color.rgb));
      // Type gets wider with the color's share, from 62% to 125%.
      button.style.setProperty('--w', `${Math.round(62 + Math.min(color.percentage / 45, 1) * 63)}%`);
      const text = document.createElement('span'), value = document.createElement('span');
      const name = document.createElement('span'), share = document.createElement('span');
      value.className = 'band-value'; name.className = 'band-name'; share.className = 'band-share';
      name.textContent = nameOf(color.rgb);
      share.textContent = `${color.percentage < 10 ? color.percentage.toFixed(1) : Math.round(color.percentage)}%`;
      text.append(value, name);
      button.append(text, share);

      button.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') highlight(i); });
      button.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') highlight(pinned); });
      button.addEventListener('focus', () => { if (button.matches(':focus-visible')) highlight(i); });
      button.addEventListener('blur', () => highlight(pinned));
      button.addEventListener('click', e => {
        if (e.pointerType === 'touch') { pinned = i; highlight(i); }
        copy(write(color, i, format()), value, () => labelBand(i));
      });
      li.append(button);
      return li;
    }));
    colors.forEach((_, i) => labelBand(i));
    bands.hidden = false;
    pending.hidden = true;
  }

  function labelBand(i) {
    const button = bands.children[i]?.firstChild, color = colors[i];
    if (!button || !color) return;
    const kind = format(), text = write(color, i, kind === 'css' ? 'hex' : kind);
    button.querySelector('.band-value').textContent = text;
    button.setAttribute('aria-label', `Copy ${text}, ${nameOf(color.rgb).toLowerCase()}, ${color.percentage}% of the picture`);
  }

  function setExport(on) { $('copyAll').disabled = $('savePng').disabled = !on; }

  function showPending(text, failed = false) {
    bands.hidden = true;
    pending.hidden = false;
    pendingText.textContent = status.textContent = text;
    retry.hidden = !failed;
    setExport(false);
  }

  /* ---------- The sort: every tile flies to the color it was grouped with ---------- */
  function sortTiles() {
    const box = stage.getBoundingClientRect(), pic = picture.getBoundingClientRect();
    const { w, h, data, labels } = pixels;
    const k = Math.min(pic.width / w, pic.height / h), iw = w * k, ih = h * k;
    const ix = pic.left - box.left + (stacked() ? (pic.width - iw) / 2 : pic.width - iw);
    const iy = pic.top - box.top + (pic.height - ih) / 2;
    const size = Math.sqrt(iw * ih / (box.width < 700 ? 1300 : 2600));
    const cols = Math.round(iw / size), rows = Math.round(ih / size), sx = iw / cols, sy = ih / rows;
    const teams = colors.map(() => []), tiles = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const p = Math.floor((r + .5) / rows * h) * w + Math.floor((c + .5) / cols * w);
      const tile = { x: ix + c * sx, y: iy + r * sy, rgb: [data[p * 4], data[p * 4 + 1], data[p * 4 + 2]], label: labels[p], start: Math.random() * .3 + labels[p] * .05 };
      teams[tile.label].push(tile); tiles.push(tile);
    }
    teams.forEach((team, i) => {
      const b = bands.children[i].getBoundingClientRect();
      const across = Math.max(1, Math.ceil(Math.sqrt(team.length * b.width / b.height)));
      const down = Math.max(1, Math.ceil(team.length / across));
      team.sort(() => Math.random() - .5).forEach((t, n) => {
        t.tw = b.width / across; t.th = b.height / down;
        t.tx = b.left - box.left + (n % across) * t.tw;
        t.ty = b.top - box.top + Math.floor(n / across) * t.th;
      });
    });

    const dpr = Math.min(devicePixelRatio || 1, 2), ctx = flight.getContext('2d');
    flight.width = box.width * dpr; flight.height = box.height * dpr;
    ctx.scale(dpr, dpr);
    const ease = gsap.parseEase('power3.inOut'), state = { t: 0 }, items = [...bands.children];
    const render = () => {
      ctx.clearRect(0, 0, box.width, box.height);
      for (const t of tiles) {
        const e = ease(gsap.utils.clamp(0, 1, (state.t - t.start) / .5));
        const to = colors[t.label].rgb, m = e * e;
        ctx.fillStyle = `rgb(${t.rgb.map((v, n) => Math.round(v + (to[n] - v) * m)).join()})`;
        ctx.fillRect(t.x + (t.tx - t.x) * e, t.y + (t.ty - t.y) * e, sx + (t.tw - sx) * e + .6, sy + (t.th - sy) * e + .6);
      }
    };
    gsap.set(items, { autoAlpha: 0 });
    gsap.set(photo, { opacity: 0 });
    render();
    motion = gsap.timeline({ onComplete: settle })
      .to(state, { t: 1, duration: 1.7, ease: 'none', onUpdate: render }, .25)
      .to(photo, { opacity: 1, duration: .5 }, 1.25)
      .to(items, { autoAlpha: 1, duration: .25, stagger: .04 }, 1.75);
  }

  function settle() {
    if (!motion) return;
    motion.kill(); motion = null;
    gsap.set([photo, ...bands.children], { clearProps: 'all' });
    bands.querySelectorAll('li').forEach((li, i) => li.style.setProperty('--share', Math.max(colors[i].percentage, .1)));
    flight.width = flight.height = 0;
  }

  const stacked = () => getComputedStyle(stage).flexDirection === 'column';

  function showPalette(next) {
    settle();
    colors = next;
    pinned = -1;
    group();
    buildBands();
    setExport(true);
    status.textContent = `Palette ready: ${colors.map(c => `${nameOf(c.rgb)} ${Math.round(c.percentage)}%`).join(', ')}.`;
    if (window.gsap && !calm.matches) sortTiles();
    drawCube();
  }

  /* ---------- Loading a picture ---------- */
  function begin() {
    request?.abort();
    request = null;
    settle();
    highlight(-1);
    fileError.textContent = '';
    return ++job;
  }

  function show(image, alt) {
    picture.style.setProperty('--ratio', image.naturalWidth / image.naturalHeight);
    stage.style.setProperty('--ratio', image.naturalWidth / image.naturalHeight);
    photo.src = image.src;
    photo.alt = alt;
    return photo.decode();
  }

  function markSample(name) {
    document.querySelectorAll('[data-sample]').forEach(b => b.setAttribute('aria-pressed', b.dataset.sample === name));
  }

  async function openSample(name) {
    const id = begin(), sample = SAMPLES[name], image = new Image();
    image.src = document.querySelector(`[data-sample=${name}] img`).src;
    try { await image.decode(); if (id === job) await show(image, sample.alt); }
    catch { if (id === job) fileError.textContent = 'The sample did not load. Check your connection and try again.'; return; }
    if (id !== job) return;
    markSample(name);
    showPalette(sample.colors.map(([hex, percentage]) => ({ hex, percentage, rgb: toRgb(hex) })));
  }

  async function openFile(file) {
    if (!file) return;
    const id = begin(), url = URL.createObjectURL(file), image = new Image();
    image.src = url;
    try { await image.decode(); if (!image.naturalWidth) throw 0; }
    catch {
      URL.revokeObjectURL(url);
      if (id === job) {
        fileError.textContent = `${file.name || 'That file'} could not be opened as a picture. Use a JPG, PNG, WebP, GIF or BMP file.`;
        if (!colors.length && lastFile) analyze(lastFile, id);
      }
      return;
    }
    if (id !== job) { URL.revokeObjectURL(url); return; }
    const old = objectUrl;
    objectUrl = url;
    colors = []; pixels = null;
    lastFile = file;
    markSample(null);
    showPending('Finding the main colors…');
    await show(image, `Your picture: ${file.name || 'pasted image'}`).catch(() => {});
    if (old) URL.revokeObjectURL(old);
    if (id !== job) return;
    if (innerWidth <= 860) stage.scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
    analyze(file, id);
  }

  async function analyze(file, id) {
    showPending('Finding the main colors…');
    const control = request = new AbortController();
    // Render's free plan sleeps when idle, so the first request can be slow.
    const slow = setTimeout(() => showPending('Still working. The server may be waking up, which can take about a minute.'), 6000);
    const limit = setTimeout(() => control.abort('timeout'), 100000);
    try {
      const body = new FormData();
      body.append('image', await prepare(file, photo), file.name || 'picture.jpg');
      if (id !== job) return;
      let response;
      try { response = await fetch('/api/analyze', { method: 'POST', body, signal: control.signal }); }
      catch {
        throw new Error(control.signal.reason === 'timeout'
          ? 'The server took too long to answer. Try again in a moment.'
          : 'The server could not be reached. Check your connection, then try again.');
      }
      // A crashed or restarting server answers with an HTML page, not JSON.
      const result = await response.json().catch(() => null);
      if (id !== job) return;
      if (!response.ok || !result?.colors?.length) throw new Error(result?.error || 'The server had a problem with this picture. Try again in a moment.');
      showPalette(result.colors);
    } catch (error) {
      if (id === job) showPending(error.message, true);
    } finally {
      clearTimeout(slow); clearTimeout(limit);
    }
  }

  /* ---------- Copy and save ---------- */
  async function copy(text, label, restore) {
    let ok = true;
    try { await navigator.clipboard.writeText(text); }
    catch {
      // Older browsers, or a page not served over HTTPS.
      const area = document.createElement('textarea');
      area.value = text; area.style.cssText = 'position:fixed;opacity:0';
      const focused = document.activeElement;
      document.body.append(area); area.select();
      ok = document.execCommand('copy');
      area.remove(); focused?.focus({ preventScroll: true });
    }
    label.textContent = ok ? 'Copied' : 'Copy blocked';
    status.textContent = ok ? `Copied ${text}` : 'The browser blocked copying.';
    clearTimeout(label.timer);
    label.timer = setTimeout(restore, 1300);
  }

  $('copyAll').addEventListener('click', e => {
    const kind = format(), lines = colors.map((c, i) => write(c, i, kind));
    const button = e.currentTarget;
    copy(kind === 'css' ? `:root {\n  ${lines.join('\n  ')}\n}` : lines.join(kind === 'hex' ? ', ' : '\n'), button, () => { button.textContent = 'Copy all'; });
  });

  $('savePng').addEventListener('click', async () => {
    await document.fonts?.ready;
    const W = 1600, H = 900, strip = 140, canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
    canvas.width = W; canvas.height = H;
    const total = colors.reduce((sum, c) => sum + c.percentage, 0);
    let x = 0;
    colors.forEach((c, i) => {
      const left = Math.round(i * W / colors.length), right = Math.round((i + 1) * W / colors.length);
      ctx.fillStyle = c.hex;
      ctx.fillRect(left, 0, right - left, H - strip);
      const next = x + c.percentage / total * W;
      ctx.fillRect(Math.round(x), H - strip, Math.round(next) - Math.round(x), strip);
      x = next;
      ctx.fillStyle = inkOn(c.rgb);
      ctx.font = '700 40px Archivo, sans-serif'; ctx.fillText(c.hex, left + 32, H - strip - 84);
      ctx.font = '400 30px Archivo, sans-serif'; ctx.fillText(`${c.percentage.toFixed(1)}%`, left + 32, H - strip - 40);
    });
    canvas.toBlob(blob => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob); link.download = 'huefound-palette.png'; link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      status.textContent = 'Palette saved as a PNG.';
    });
  });

  /* ---------- Color cube ---------- */
  function drawCube() {
    const width = cube.clientWidth, height = cube.clientHeight;
    if (!width) return;
    const dpr = Math.min(devicePixelRatio || 1, 2), ctx = cube.getContext('2d'), style = getComputedStyle(root);
    const ink = style.getPropertyValue('--ink'), ground = style.getPropertyValue('--ground'), line = style.getPropertyValue('--line');
    if (cube.width !== Math.round(width * dpr)) { cube.width = Math.round(width * dpr); cube.height = Math.round(height * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const a = turn.value * Math.PI / 180, tilt = .42, scale = Math.min(width, height) * .53;
    const project = ([r, g, b]) => {
      const x = r / 255 - .5, y = g / 255 - .5, z = b / 255 - .5;
      const px = x * Math.cos(a) - z * Math.sin(a), pz = x * Math.sin(a) + z * Math.cos(a);
      return [width / 2 + px * scale, height / 2 - (y * Math.cos(tilt) - pz * Math.sin(tilt)) * scale, pz * Math.cos(tilt) + y * Math.sin(tilt)];
    };
    ctx.strokeStyle = line; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) for (const bit of [1, 2, 4]) {
      if (i & bit) continue;
      const corner = n => project([n & 1 ? 255 : 0, n & 2 ? 255 : 0, n & 4 ? 255 : 0]);
      const from = corner(i), to = corner(i | bit);
      ctx.moveTo(from[0], from[1]); ctx.lineTo(to[0], to[1]);
    }
    ctx.stroke();
    points.map(p => [project(p.rgb), p]).sort((m, n) => m[0][2] - n[0][2]).forEach(([[x, y], p]) => {
      ctx.fillStyle = `rgb(${(grouped.checked ? colors[p.label]?.rgb || p.rgb : p.rgb).join()})`;
      ctx.fillRect(x - 2, y - 2, 4, 4);
    });
    colors.forEach(c => {
      const [x, y] = project(c.rgb), radius = 7 + Math.sqrt(c.percentage) * 1.6;
      ctx.beginPath(); ctx.arc(x, y, radius, 0, 7);
      ctx.fillStyle = c.hex; ctx.fill();
      ctx.lineWidth = 6; ctx.strokeStyle = ink; ctx.stroke();
      ctx.lineWidth = 2.5; ctx.strokeStyle = ground; ctx.stroke();
    });
    ctx.font = '600 15px Archivo, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    [['Black', [0, 0, 0]], ['Red', [255, 0, 0]], ['Green', [0, 255, 0]], ['Blue', [0, 0, 255]], ['White', [255, 255, 255]]].forEach(([text, rgb]) => {
      const [x, y] = project(rgb.map(v => v ? 278 : -23));
      ctx.lineWidth = 5; ctx.lineJoin = 'round'; ctx.strokeStyle = ground; ctx.strokeText(text, x, y);
      ctx.fillStyle = ink; ctx.fillText(text, x, y);
    });
  }

  let grab = null;
  cube.addEventListener('pointerdown', e => { window.gsap?.killTweensOf(turn); grab = { x: e.clientX, from: +turn.value }; cube.setPointerCapture(e.pointerId); });
  cube.addEventListener('pointermove', e => { if (grab) { turn.value = (((grab.from - (e.clientX - grab.x) * .5) % 360) + 360) % 360; drawCube(); } });
  ['pointerup', 'pointercancel'].forEach(n => cube.addEventListener(n, () => { grab = null; }));
  turn.addEventListener('input', () => { window.gsap?.killTweensOf(turn); drawCube(); });
  grouped.addEventListener('change', drawCube);
  // One quarter turn the first time it is seen, to show that it has depth.
  new IntersectionObserver((entries, watcher) => {
    if (!entries.some(e => e.isIntersecting)) return;
    watcher.disconnect();
    if (window.gsap && !calm.matches) gsap.fromTo(turn, { value: 125 }, { value: 35, duration: 1.8, ease: 'power2.out', onUpdate: drawCube });
  }, { threshold: .5 }).observe(cube);

  /* ---------- Page events ---------- */
  fileInput.addEventListener('change', () => { openFile(fileInput.files[0]); fileInput.value = ''; });
  retry.addEventListener('click', () => { if (lastFile) analyze(lastFile, begin()); });
  document.querySelectorAll('[data-sample]').forEach(b => b.addEventListener('click', () => openSample(b.dataset.sample)));
  document.querySelectorAll('input[name=format]').forEach(r => r.addEventListener('change', () => colors.forEach((_, i) => labelBand(i))));

  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  addEventListener('dragenter', e => { if (hasFiles(e)) { e.preventDefault(); depth++; drop.hidden = false; } });
  addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; drop.hidden = true; } });
  addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; drop.hidden = true; openFile(e.dataTransfer.files[0]); });
  addEventListener('paste', e => { const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/')); if (file) openFile(file); });
  addEventListener('pointerdown', e => { if (pinned >= 0 && !e.target.closest('.band')) { pinned = -1; highlight(-1); } });
  let width = innerWidth;
  addEventListener('resize', () => { if (innerWidth !== width) { width = innerWidth; settle(); } drawCube(); });

  function setGround(value) {
    root.dataset.ground = value;
    document.querySelector('meta[name=theme-color]').content = getComputedStyle(root).getPropertyValue('--ground').trim();
    drawCube();
  }
  document.querySelectorAll('input[name=ground]').forEach(r => r.addEventListener('change', () => {
    setGround(r.value);
    try { localStorage.setItem('ground', r.value); } catch { /* private mode */ }
  }));
  let saved = null;
  try { saved = localStorage.getItem('ground'); } catch { /* private mode */ }
  const savedInput = ['white', 'grey', 'black'].includes(saved) && document.querySelector(`input[name=ground][value=${saved}]`);
  if (savedInput) { savedInput.checked = true; setGround(saved); }

  document.fonts?.ready.then(drawCube);
  openSample('flower');
})();
