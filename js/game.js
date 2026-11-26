// ---------------------------------------------------------------------------
//  Logika gry: bohater, sterowanie, automatyczne powiększenie, HUD.
//
//  Kluczowa idea: skala widoku = K * (odległość bohatera od brzegu zbioru).
//  Gdy lecisz w stronę brzegu, odległość maleje, więc świat rośnie —
//  brzeg zawsze pozostaje w podobnej odległości na ekranie, a Ty schodzisz
//  coraz głębiej. Prędkość jest liczona w jednostkach ekranu, więc w świecie
//  maleje razem ze skalą (jak u Zenona — brzegu nigdy się nie dotyka).
// ---------------------------------------------------------------------------

(() => {
  const START = { x: -0.6, y: -1.05, theta: Math.PI / 2 };
  const K_VIEW = 3.0;          // ile "odległości do brzegu" mieści się w pół ekranu
  const MIN_SCALE = 1e-28;     // granica precyzji double-double
  const MAX_SCALE = 2.6;
  const ACCEL = 1.7;           // przyspieszenie (pół-ekrany / s^2)
  const DRAG = 1.9;
  const TURN = 2.6;            // rad / s
  const BOOST = 2.6;
  const TRAIL_LIFE = 7.0;

  const fractalCanvas = document.getElementById('fractal');
  const overlay = document.getElementById('overlay');
  const octx = overlay.getContext('2d');
  const $ = id => document.getElementById(id);

  let renderer;
  try {
    renderer = new MandelbrotRenderer(fractalCanvas);
  } catch (e) {
    $('error').textContent = 'Nie udało się uruchomić WebGL2:\n\n' + e.message;
    $('error').classList.remove('hidden');
    throw e;
  }

  const ORBIT_SIZE = REF_TEX_W * REF_TEX_H * 2;
  let orbitCur = new Float32Array(ORBIT_SIZE);
  let orbitTmp = new Float32Array(ORBIT_SIZE);

  const minimap = { w: 220, h: 154, x0: -2.35, x1: 0.85, y0: -1.12, y1: 1.12 };
  minimap.img = renderMinimap(minimap.w, minimap.h, minimap.x0, minimap.x1, minimap.y0, minimap.y1);

  const S = {
    // pozycja bohatera w double-double
    xh: START.x, xl: 0, yh: START.y, yl: 0,
    theta: START.theta,
    vx: 0, vy: 0,              // prędkość w pół-ekranach / s (orientacja świata)
    scale: 2, zoomBias: 1, camAngle: 0, camFollow: true,
    de: 1, refLen: 1, refEscaped: true, refCap: 0,
    iterMul: 1, maxIter: 300,
    palette: 0, density: 0.09, phase: 0, animColors: true, edgeGlow: 0.85,
    showHelp: true, showMap: true, autoRes: true, resScale: 1,
    record: 0, shake: 0, time: 0, started: false,
  };

  const keys = new Set();
  const pointer = { down: false, x: 0, y: 0 };
  const trail = [];
  const sparks = [];

  // ------------------------------------------------------------ helpers
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const wrapAngle = a => Math.atan2(Math.sin(a), Math.cos(a));
  const log10 = Math.log10;

  function computeMaxIter() {
    const depth = Math.max(0, log10(MAX_SCALE / S.scale));
    return Math.round(clamp((260 + 160 * depth) * S.iterMul, 64, MAX_LOOP));
  }
  function heroIterCap() { return Math.min(REF_TEX_W * REF_TEX_H - 2, S.maxIter * 2); }

  /** Próbuje policzyć orbitę dla nowej pozycji; zwraca true, jeśli punkt jest poza zbiorem. */
  function tryReference(xh, xl, yh, yl) {
    const cap = heroIterCap();
    const r = computeOrbit(xh, xl, yh, yl, cap, orbitTmp);
    if (!r.escaped) return false;
    const t = orbitCur; orbitCur = orbitTmp; orbitTmp = t;
    S.xh = xh; S.xl = xl; S.yh = yh; S.yl = yl;
    S.refLen = r.len; S.refEscaped = true; S.refCap = cap; S.de = r.de;
    renderer.uploadOrbit(orbitCur, r.len);
    return true;
  }

  function resetGame() {
    S.vx = S.vy = 0;
    S.theta = START.theta;
    S.camAngle = S.theta - Math.PI / 2;
    S.zoomBias = 1;
    S.maxIter = 400;
    tryReference(START.x, 0, START.y, 0);
    S.scale = clamp(S.de * K_VIEW, MIN_SCALE, MAX_SCALE);
    S.maxIter = computeMaxIter();
    trail.length = 0;
  }

  let toastTimer = 0;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 1600);
  }

  const PALETTES = ['Klasyczna', 'Tęcza', 'Zorza', 'Ametyst', 'Miedź'];

  // ------------------------------------------------------------ input
  function start() {
    if (S.started) return;
    S.started = true;
    $('intro').classList.add('gone');
  }

  addEventListener('keydown', e => {
    start();
    keys.add(e.code);
    switch (e.code) {
      case 'KeyP': S.palette = (S.palette + 1) % PALETTES.length; toast('Paleta: ' + PALETTES[S.palette]); break;
      case 'KeyT': S.animColors = !S.animColors; toast('Animacja barw: ' + (S.animColors ? 'wł.' : 'wył.')); break;
      case 'KeyC': S.camFollow = !S.camFollow; toast('Obrót kamery: ' + (S.camFollow ? 'za bohaterem' : 'stały')); break;
      case 'KeyM': S.showMap = !S.showMap; break;
      case 'KeyH': S.showHelp = !S.showHelp; $('help').classList.toggle('hidden', !S.showHelp); break;
      case 'KeyG': S.edgeGlow = S.edgeGlow > 0 ? 0 : 0.85; toast('Blask krawędzi: ' + (S.edgeGlow ? 'wł.' : 'wył.')); break;
      case 'KeyR': S.autoRes = !S.autoRes; if (!S.autoRes) S.resScale = 1; toast('Jakość: ' + (S.autoRes ? 'automatyczna' : 'pełna')); break;
      case 'BracketLeft': S.iterMul = clamp(S.iterMul / 1.25, 0.2, 8); toast('Iteracje ×' + S.iterMul.toFixed(2)); break;
      case 'BracketRight': S.iterMul = clamp(S.iterMul * 1.25, 0.2, 8); toast('Iteracje ×' + S.iterMul.toFixed(2)); break;
      case 'Minus': S.density /= 1.2; break;
      case 'Equal': S.density *= 1.2; break;
      case 'Backspace': resetGame(); toast('Powrót na start'); e.preventDefault(); break;
    }
    if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
  });
  addEventListener('keyup', e => keys.delete(e.code));
  addEventListener('blur', () => keys.clear());

  overlay.addEventListener('pointerdown', e => {
    start();
    pointer.down = true; pointer.x = e.clientX; pointer.y = e.clientY;
    overlay.setPointerCapture(e.pointerId);
  });
  overlay.addEventListener('pointermove', e => { pointer.x = e.clientX; pointer.y = e.clientY; });
  overlay.addEventListener('pointerup', () => { pointer.down = false; });
  overlay.addEventListener('pointercancel', () => { pointer.down = false; });
  $('intro').addEventListener('pointerdown', start);
  overlay.addEventListener('wheel', e => {
    S.zoomBias = clamp(S.zoomBias * Math.exp(-e.deltaY * 0.0015), 0.05, 40);
    e.preventDefault();
  }, { passive: false });

  // ------------------------------------------------------------ update
  function update(dt) {
    S.time += dt;
    if (S.animColors) S.phase += dt * 0.04;

    // --- sterowanie
    let thrust = 0, turn = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) thrust += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) thrust -= 0.6;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) turn += 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) turn -= 1;
    if (keys.has('KeyE')) S.zoomBias = clamp(S.zoomBias * Math.exp(dt * 1.4), 0.05, 40);
    if (keys.has('KeyQ')) S.zoomBias = clamp(S.zoomBias * Math.exp(-dt * 1.4), 0.05, 40);

    if (pointer.down) {
      const sx = pointer.x - innerWidth / 2, sy = innerHeight / 2 - pointer.y;
      const target = Math.atan2(sy, sx) + S.camAngle;
      const diff = wrapAngle(target - S.theta);
      S.theta += clamp(diff, -TURN * 1.5 * dt, TURN * 1.5 * dt);
      const r = Math.hypot(sx, sy) / (innerHeight / 2);
      thrust = Math.max(thrust, clamp(r * 3, 0, 1));
    }
    S.theta = wrapAngle(S.theta + turn * TURN * dt);

    const boost = (keys.has('ShiftLeft') || keys.has('ShiftRight')) ? BOOST : 1;
    const hx = Math.cos(S.theta), hy = Math.sin(S.theta);
    S.vx += hx * thrust * ACCEL * boost * dt;
    S.vy += hy * thrust * ACCEL * boost * dt;
    const drag = Math.exp(-DRAG * dt);
    S.vx *= drag; S.vy *= drag;

    // --- ruch w świecie: prędkość ekranowa * skala, ograniczona przez odległość do brzegu
    let stepX = S.vx * S.scale * dt, stepY = S.vy * S.scale * dt;
    const stepLen = Math.hypot(stepX, stepY);
    const maxStep = 0.5 * S.de;
    if (stepLen > maxStep) { stepX *= maxStep / stepLen; stepY *= maxStep / stepLen; }

    let moved = false;
    if (stepLen > 0) {
      ddAdd(S.xh, S.xl, stepX, 0); const nxh = _rh, nxl = _rl;
      ddAdd(S.yh, S.yl, stepY, 0); const nyh = _rh, nyl = _rl;
      if (nxh * nxh + nyh * nyh > 9) {
        S.vx *= -0.5; S.vy *= -0.5;   // krawędź świata
      } else if (tryReference(nxh, nxl, nyh, nyl)) {
        moved = true;
      } else {
        // wpadlibyśmy do wnętrza zbioru — odbicie
        S.vx *= -0.35; S.vy *= -0.35;
        S.shake = 0.35;
        toast('Wnętrze zbioru jest nieprzenikalne');
      }
    }
    if (!moved && S.refEscaped && heroIterCap() > S.refCap) {
      // więcej iteracji niż mieliśmy — przelicz referencję (bez ruchu)
      tryReference(S.xh, S.xl, S.yh, S.yl);
    }

    // --- automatyczne powiększenie
    const target = clamp(S.de * K_VIEW / S.zoomBias, MIN_SCALE, MAX_SCALE);
    const k = 1 - Math.exp(-dt * 2.8);
    S.scale = Math.exp(Math.log(S.scale) + (Math.log(target) - Math.log(S.scale)) * k);
    S.maxIter = computeMaxIter();

    const depth = log10(MAX_SCALE / S.scale);
    if (depth > S.record + 0.999 && S.started && Math.floor(depth) > Math.floor(S.record)) {
      toast('Nowa głębokość: 10^' + Math.floor(depth));
    }
    S.record = Math.max(S.record, depth);
    if (target <= MIN_SCALE * 1.0001 && !S.floorWarned) {
      S.floorWarned = true;
      toast('Granica precyzji double-double (~10^28) — dalej potrzebna arytmetyka dowolnej precyzji');
    } else if (target > MIN_SCALE * 10) {
      S.floorWarned = false;
    }

    // --- kamera
    if (S.camFollow) {
      const want = S.theta - Math.PI / 2;
      S.camAngle = wrapAngle(S.camAngle + wrapAngle(want - S.camAngle) * (1 - Math.exp(-dt * 3)));
    } else {
      S.camAngle = wrapAngle(S.camAngle * Math.exp(-dt * 3));
    }

    // --- ślad i iskry
    if (moved) {
      const last = trail[trail.length - 1];
      let far = true;
      if (last) {
        const dx = (last.xh - S.xh) + (last.xl - S.xl), dy = (last.yh - S.yh) + (last.yl - S.yl);
        far = Math.hypot(dx, dy) > S.scale * 0.015;
      }
      if (far) trail.push({ xh: S.xh, xl: S.xl, yh: S.yh, yl: S.yl, t: S.time });
    }
    while (trail.length && (S.time - trail[0].t > TRAIL_LIFE || trail.length > 600)) trail.shift();

    if (thrust > 0) {
      for (let i = 0; i < 2 * boost; i++) {
        const a = S.theta - S.camAngle + Math.PI + (Math.random() - 0.5) * 0.7;
        const sp = 60 + Math.random() * 120 * boost;
        sparks.push({ x: 0, y: 0, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 0.5 + Math.random() * 0.4, age: 0 });
      }
    }
    for (const s of sparks) { s.age += dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.96; s.vy *= 0.96; }
    for (let i = sparks.length - 1; i >= 0; i--) if (sparks[i].age > sparks[i].life) sparks.splice(i, 1);

    S.shake = Math.max(0, S.shake - dt);
  }

  // ------------------------------------------------------------ rendering
  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const ow = Math.round(innerWidth * dpr), oh = Math.round(innerHeight * dpr);
    if (overlay.width !== ow || overlay.height !== oh) { overlay.width = ow; overlay.height = oh; }
    const rs = S.resScale * Math.min(dpr, 1.5);
    renderer.resize(Math.max(64, Math.round(innerWidth * rs)), Math.max(64, Math.round(innerHeight * rs)));
  }

  function drawOverlay() {
    const dpr = overlay.width / innerWidth;
    const W = overlay.width, H = overlay.height;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, W, H);

    const shakeX = S.shake > 0 ? (Math.random() - 0.5) * 12 * S.shake : 0;
    const shakeY = S.shake > 0 ? (Math.random() - 0.5) * 12 * S.shake : 0;
    const cx = W / 2 + shakeX * dpr, cy = H / 2 + shakeY * dpr;
    const halfH = H / 2;
    const ca = Math.cos(-S.camAngle), sa = Math.sin(-S.camAngle);

    // ślad (w świecie → ekran)
    octx.lineCap = 'round';
    for (let i = 1; i < trail.length; i++) {
      const a = trail[i - 1], b = trail[i];
      const p1 = worldToScreen(a, ca, sa, cx, cy, halfH);
      const p2 = worldToScreen(b, ca, sa, cx, cy, halfH);
      if (Math.abs(p1[0]) > 1e5 || Math.abs(p2[0]) > 1e5) continue;
      const age = (S.time - b.t) / TRAIL_LIFE;
      octx.strokeStyle = `rgba(255, 220, 150, ${0.55 * (1 - age)})`;
      octx.lineWidth = (1 + 2.5 * (1 - age)) * dpr;
      octx.beginPath(); octx.moveTo(p1[0], p1[1]); octx.lineTo(p2[0], p2[1]); octx.stroke();
    }
    if (trail.length) {
      const p = worldToScreen(trail[trail.length - 1], ca, sa, cx, cy, halfH);
      octx.strokeStyle = 'rgba(255, 220, 150, 0.55)';
      octx.lineWidth = 3.5 * dpr;
      octx.beginPath(); octx.moveTo(p[0], p[1]); octx.lineTo(cx, cy); octx.stroke();
    }

    // iskry silnika
    octx.globalCompositeOperation = 'lighter';
    for (const s of sparks) {
      const f = 1 - s.age / s.life;
      octx.fillStyle = `rgba(255, ${150 + 80 * f | 0}, 80, ${f * 0.8})`;
      const x = cx + s.x * dpr, y = cy - s.y * dpr;
      octx.beginPath(); octx.arc(x, y, (1 + 2 * f) * dpr, 0, 6.283); octx.fill();
    }

    // bohater — świecąca iskra ze strzałką kierunku
    const sh = S.theta - S.camAngle;              // kierunek na ekranie (oś y w górę)
    const pulse = 1 + 0.12 * Math.sin(S.time * 5);
    const R = 34 * dpr * pulse;
    const g = octx.createRadialGradient(cx, cy, 0, cx, cy, R);
    g.addColorStop(0, 'rgba(255,255,240,0.95)');
    g.addColorStop(0.18, 'rgba(255,220,140,0.7)');
    g.addColorStop(0.5, 'rgba(255,140,60,0.18)');
    g.addColorStop(1, 'rgba(255,100,40,0)');
    octx.fillStyle = g;
    octx.beginPath(); octx.arc(cx, cy, R, 0, 6.283); octx.fill();
    octx.globalCompositeOperation = 'source-over';

    octx.save();
    octx.translate(cx, cy);
    octx.rotate(-sh);
    const s = 11 * dpr;
    octx.fillStyle = '#fffaf0';
    octx.strokeStyle = 'rgba(40,20,0,0.6)';
    octx.lineWidth = 1.2 * dpr;
    octx.beginPath();
    octx.moveTo(s * 1.4, 0);
    octx.lineTo(-s * 0.8, s * 0.75);
    octx.lineTo(-s * 0.35, 0);
    octx.lineTo(-s * 0.8, -s * 0.75);
    octx.closePath();
    octx.fill(); octx.stroke();
    octx.restore();

    // minimapa
    if (S.showMap) {
      const m = minimap;
      const mw = m.w * dpr, mh = m.h * dpr;
      const mx = W - mw - 14 * dpr, my = 14 * dpr;
      octx.globalAlpha = 1;
      octx.drawImage(m.img, mx, my, mw, mh);
      octx.globalAlpha = 1;
      octx.strokeStyle = 'rgba(255,255,255,0.25)';
      octx.lineWidth = 1 * dpr;
      octx.strokeRect(mx, my, mw, mh);
      const px = mx + (S.xh - m.x0) / (m.x1 - m.x0) * mw;
      const py = my + (m.y1 - S.yh) / (m.y1 - m.y0) * mh;
      // ramka widoku (jeśli jeszcze widoczna w tej skali)
      const vh = S.scale / (m.y1 - m.y0) * mh;
      if (vh > 3 * dpr) {
        const vw = vh * innerWidth / innerHeight;
        octx.save();
        octx.translate(px, py); octx.rotate(-S.camAngle);
        octx.strokeStyle = 'rgba(255,220,150,0.8)';
        octx.strokeRect(-vw, -vh, 2 * vw, 2 * vh);
        octx.restore();
      }
      octx.fillStyle = '#ffd27a';
      octx.beginPath(); octx.arc(px, py, 3.5 * dpr, 0, 6.283); octx.fill();
      octx.strokeStyle = '#ffd27a';
      octx.beginPath(); octx.moveTo(px, py);
      octx.lineTo(px + Math.cos(S.theta) * 12 * dpr, py - Math.sin(S.theta) * 12 * dpr); octx.stroke();
    }
  }

  function worldToScreen(p, ca, sa, cx, cy, halfH) {
    const dx = (p.xh - S.xh) + (p.xl - S.xl);
    const dy = (p.yh - S.yh) + (p.yl - S.yl);
    const rx = (dx * ca - dy * sa) / S.scale * halfH;
    const ry = (dx * sa + dy * ca) / S.scale * halfH;
    return [cx + rx, cy - ry];
  }

  function fmtExp(v) {
    if (v < 1000) return v.toFixed(v < 10 ? 2 : 0);
    const e = Math.floor(log10(v));
    return (v / Math.pow(10, e)).toFixed(2) + '·10^' + e;
  }

  let hudT = 0, fpsEma = 16.7;
  function updateHud(dt) {
    hudT += dt;
    if (hudT < 0.1) return;
    hudT = 0;
    const zoom = MAX_SCALE / S.scale;
    $('hZoom').textContent = '×' + fmtExp(zoom);
    $('hDepth').textContent = log10(zoom).toFixed(2);
    $('hRecord').textContent = S.record.toFixed(2);
    $('hIter').textContent = S.maxIter + ' (ref ' + S.refLen + ')';
    $('hDist').textContent = (S.de / S.scale * 100).toFixed(0) + '% ekranu';
    $('hBias').textContent = S.zoomBias === 1 ? 'auto' : 'auto ×' + S.zoomBias.toFixed(2);
    $('hRes').textContent = Math.round(S.resScale * 100) + '%' + (S.autoRes ? ' (auto)' : '');
    $('hFps').textContent = (1000 / fpsEma).toFixed(0);
    const px = S.scale / (innerHeight / 2);
    const digits = clamp(Math.ceil(-log10(px)) + 1, 6, 34);
    $('hRe').textContent = ddToString(S.xh, S.xl, digits);
    $('hIm').textContent = ddToString(S.yh, S.yl, digits);
  }

  // ------------------------------------------------------------ main loop
  let last = performance.now(), resT = 0;
  function frame(now) {
    const dtMs = Math.min(100, now - last);
    last = now;
    const dt = dtMs / 1000;
    fpsEma += (dtMs - fpsEma) * 0.08;

    // automatyczna rozdzielczość: utrzymujemy płynność
    resT += dt;
    if (S.autoRes && resT > 0.5) {
      resT = 0;
      if (fpsEma > 26) S.resScale = Math.max(0.3, S.resScale * 0.85);
      else if (fpsEma < 18.5 && S.resScale < 1) S.resScale = Math.min(1, S.resScale * 1.08);
    }

    update(dt);
    resize();
    renderer.draw({
      refLen: S.refLen, maxIter: S.maxIter, scale: S.scale, angle: S.camAngle,
      cx: S.xh, cy: S.yh, time: S.time, density: S.density, phase: S.phase,
      palette: S.palette, edgeGlow: S.edgeGlow,
    });
    drawOverlay();
    updateHud(dt);
    requestAnimationFrame(frame);
  }

  resetGame();
  requestAnimationFrame(frame);
  window.__game = S; // do debugowania z konsoli
})();
