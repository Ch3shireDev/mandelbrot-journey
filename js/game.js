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
  const ZOOM_SMOOTH = 1.2;     // wygładzanie celu zoomu (1/s)
  const ZOOM_FOLLOW = 0.9;     // jak szybko kamera dąży do celu (1/s)
  const ZOOM_MAX_RATE = 0.3;   // maks. tempo zoomu (rzędy wielkości / s)
  const SEEK_SPEED = 1.1;      // maks. prędkość lotu do celu (pół-ekrany / s)
  const SEEK_GAIN = 2.2;       // jak szybko zwalnia przy celu
  const ARRIVE = 0.01;         // cel osiągnięty (pół-ekrany)

  const IS_TOUCH = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
  const SMALL = () => Math.min(innerWidth, innerHeight) < 500 || innerWidth < 700;
  if (IS_TOUCH) document.body.classList.add('touch');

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

  const ORBIT_SIZE = REF_TEX_W * REF_TEX_H * REF_STRIDE;
  let orbitCur = new Float32Array(ORBIT_SIZE);
  let orbitTmp = new Float32Array(ORBIT_SIZE);

  const minimap = { w: 220, h: 154, x0: -2.35, x1: 0.85, y0: -1.12, y1: 1.12 };
  minimap.img = renderMinimap(minimap.w, minimap.h, minimap.x0, minimap.x1, minimap.y0, minimap.y1);

  const S = {
    // pozycja bohatera w double-double
    xh: START.x, xl: 0, yh: START.y, yl: 0,
    theta: START.theta,
    vx: 0, vy: 0,              // prędkość w pół-ekranach / s (orientacja świata)
    scale: 2, zoomBias: 1, camAngle: 0, camFollow: !IS_TOUCH,
    de: 1, refLen: 1, refEscaped: true, refCap: 0,
    iterMul: 1, maxIter: 300,
    palette: 0, density: 0.09, phase: 0, animColors: true, edgeGlow: 0.85,
    showHelp: true, showMap: true, hudOpen: !SMALL(), autoRes: true, resScale: 1,
    record: 0, shake: 0, time: 0, started: false,
  };

  const keys = new Set();
  const pointer = { down: false, x: 0, y: 0 };
  // cel lotu (punkt świata w double-double) — tam leci bohater po dotknięciu / kliknięciu
  const seek = { on: false, xh: 0, xl: 0, yh: 0, yl: 0, t: 0 };
  const touches = new Map();   // aktywne wskaźniki (do szczypania)
  let pinchDist = 0;
  const trail = [];
  const sparks = [];

  // ------------------------------------------------------------ helpers
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const wrapAngle = a => Math.atan2(Math.sin(a), Math.cos(a));
  const log10 = Math.log10;

  function computeMaxIter() {
    const depth = Math.max(0, log10(MAX_SCALE / S.scale));
    // Piksele wokół bohatera leżą bliżej brzegu niż on sam, więc potrzebują
    // więcej iteracji niż jego orbita. Bez tego przy minibrotach (orbita bohatera
    // ma tysiące iteracji) limit z samej głębokości był za niski i obraz zalewała czerń.
    const need = Math.max(260 + 160 * depth, 2 * S.refLen);
    return Math.round(clamp(need * S.iterMul, 64, MAX_LOOP));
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
    S.zoomGoal = Math.log(S.scale);
    S.maxIter = computeMaxIter();
    trail.length = 0;
    seek.on = false;
  }

  /** Ustawia cel lotu w punkcie ekranu (px CSS). */
  function setSeekFromScreen(px, py) {
    const halfH = innerHeight / 2;
    const sx = px - innerWidth / 2, sy = halfH - py;
    const c = Math.cos(S.camAngle), sn = Math.sin(S.camAngle);
    const k = S.scale / halfH;
    const dx = (sx * c - sn * sy) * k, dy = (sx * sn + sy * c) * k;
    ddAdd(S.xh, S.xl, dx, 0); seek.xh = _rh; seek.xl = _rl;
    ddAdd(S.yh, S.yl, dy, 0); seek.yh = _rh; seek.yl = _rl;
    seek.on = true;
  }

  function setHud(open) {
    S.hudOpen = open;
    $('hud').classList.toggle('collapsed', !open);
  }
  function setHelp(show) {
    S.showHelp = show;
    $('help').classList.toggle('hidden', !show);
  }
  function zoomBy(f) {
    S.zoomBias = clamp(S.zoomBias * f, 0.05, 40);
    toast(S.zoomBias === 1 ? 'Zoom: auto' : 'Zoom ×' + S.zoomBias.toFixed(2));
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
  function nextPalette() { S.palette = (S.palette + 1) % PALETTES.length; toast('Paleta: ' + PALETTES[S.palette]); }

  // ------------------------------------------------------------ input
  function start() {
    if (S.started) return;
    S.started = true;
    $('intro').classList.add('gone');
    // na małym ekranie pomoc znika sama po chwili (przycisk "?" przywraca)
    if (SMALL()) setTimeout(() => setHelp(false), 7000);
  }

  addEventListener('keydown', e => {
    start();
    keys.add(e.code);
    switch (e.code) {
      case 'KeyP': nextPalette(); break;
      case 'KeyT': S.animColors = !S.animColors; toast('Animacja barw: ' + (S.animColors ? 'wł.' : 'wył.')); break;
      case 'KeyC': S.camFollow = !S.camFollow; toast('Obrót kamery: ' + (S.camFollow ? 'za bohaterem' : 'stały')); break;
      case 'KeyM': S.showMap = !S.showMap; break;
      case 'KeyH': setHelp(!S.showHelp); break;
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

  // Kliknięcie / dotknięcie ustawia cel lotu; przeciąganie go przesuwa;
  // dwa palce = szczypanie (zoom), wtedy cel nie jest zmieniany.
  const pinchSpan = () => {
    const [a, b] = [...touches.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  overlay.addEventListener('pointerdown', e => {
    start();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    overlay.setPointerCapture(e.pointerId);
    if (touches.size === 1) {
      pointer.down = true; pointer.x = e.clientX; pointer.y = e.clientY;
      setSeekFromScreen(e.clientX, e.clientY);
    } else if (touches.size === 2) {
      pointer.down = false;
      pinchDist = pinchSpan();
    }
  });
  overlay.addEventListener('pointermove', e => {
    const t = touches.get(e.pointerId);
    if (!t) return;
    t.x = e.clientX; t.y = e.clientY;
    if (touches.size >= 2) {
      const d = pinchSpan();
      if (pinchDist > 0 && d > 0) S.zoomBias = clamp(S.zoomBias * d / pinchDist, 0.05, 40);
      pinchDist = d;
    } else if (pointer.down) {
      pointer.x = e.clientX; pointer.y = e.clientY;
      setSeekFromScreen(e.clientX, e.clientY);
    }
  });
  const pointerEnd = e => {
    touches.delete(e.pointerId);
    if (touches.size < 2) pinchDist = 0;
    if (touches.size === 0) pointer.down = false;
  };
  overlay.addEventListener('pointerup', pointerEnd);
  overlay.addEventListener('pointercancel', pointerEnd);
  $('intro').addEventListener('pointerdown', start);

  $('hud').addEventListener('click', () => setHud(!S.hudOpen));
  $('helpClose').addEventListener('click', () => setHelp(false));
  const ACTIONS = {
    zoomIn: () => zoomBy(1.5), zoomOut: () => zoomBy(1 / 1.5),
    map: () => { S.showMap = !S.showMap; },
    palette: nextPalette,
    hud: () => setHud(!S.hudOpen),
    help: () => setHelp(!S.showHelp),
    reset: () => { resetGame(); toast('Powrót na start'); },
  };
  for (const b of document.querySelectorAll('#toolbar button')) {
    b.addEventListener('click', e => { start(); ACTIONS[b.dataset.act](); e.stopPropagation(); });
  }
  setHud(S.hudOpen);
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

    if (thrust !== 0 || turn !== 0) seek.on = false;   // klawiatura przejmuje stery
    S.theta = wrapAngle(S.theta + turn * TURN * dt);

    const boost = (keys.has('ShiftLeft') || keys.has('ShiftRight')) ? BOOST : 1;
    if (seek.on) {
      // Lot prosto do celu: prędkość jest od razu kierowana na cel (bez zakrętów
      // po łuku) i maleje przy dojściu, więc bohater zatrzymuje się w punkcie.
      const dx = (seek.xh - S.xh) + (seek.xl - S.xl);
      const dy = (seek.yh - S.yh) + (seek.yl - S.yl);
      const dist = Math.hypot(dx, dy) / S.scale;          // w pół-ekranach
      if (dist < ARRIVE && !pointer.down) {
        seek.on = false;
        S.vx = S.vy = 0;                                   // stop w punkcie, bez dryfu
      } else if (dist > 1e-9) {
        const sp = Math.min(SEEK_SPEED * boost, dist * SEEK_GAIN);
        const ux = dx / (dist * S.scale), uy = dy / (dist * S.scale);
        const k = 1 - Math.exp(-dt * 7);
        S.vx += (ux * sp - S.vx) * k;
        S.vy += (uy * sp - S.vy) * k;
        const want = Math.atan2(uy, ux);
        S.theta = wrapAngle(S.theta + wrapAngle(want - S.theta) * (1 - Math.exp(-dt * 14)));
        thrust = clamp(sp / SEEK_SPEED, 0, 1) * (dist > 0.05 ? 1 : 0);
      }
    }
    if (!seek.on) {
      const hx = Math.cos(S.theta), hy = Math.sin(S.theta);
      S.vx += hx * thrust * ACCEL * boost * dt;
      S.vy += hy * thrust * ACCEL * boost * dt;
      const drag = Math.exp(-DRAG * dt);
      S.vx *= drag; S.vy *= drag;
    }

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
        seek.on = false;
      } else if (tryReference(nxh, nxl, nyh, nyl)) {
        moved = true;
      } else {
        // wpadlibyśmy do wnętrza zbioru — odbicie
        S.vx *= -0.35; S.vy *= -0.35;
        S.shake = 0.35;
        seek.on = false;
        toast('Wnętrze zbioru jest nieprzenikalne');
      }
    }
    if (!moved && S.refEscaped && heroIterCap() > S.refCap) {
      // więcej iteracji niż mieliśmy — przelicz referencję (bez ruchu)
      tryReference(S.xh, S.xl, S.yh, S.yl);
    }

    // --- automatyczne powiększenie
    // Odległość do brzegu skacze przy nitkach i zatokach zbioru, więc najpierw
    // wygładzamy cel (w skali log), a potem ograniczamy tempo zmiany zoomu.
    const target = clamp(S.de * K_VIEW / S.zoomBias, MIN_SCALE, MAX_SCALE);
    const lt = Math.log(target);
    S.zoomGoal = S.zoomGoal === undefined ? lt : S.zoomGoal + (lt - S.zoomGoal) * (1 - Math.exp(-dt * ZOOM_SMOOTH));
    const ls = Math.log(S.scale);
    const want = (S.zoomGoal - ls) * (1 - Math.exp(-dt * ZOOM_FOLLOW));
    const maxD = ZOOM_MAX_RATE * Math.LN10 * dt;
    S.scale = Math.exp(ls + clamp(want, -maxD, maxD));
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

    // znacznik celu lotu
    if (seek.on) {
      const p = worldToScreen(seek, ca, sa, cx, cy, halfH);
      if (Math.abs(p[0]) < 1e5 && Math.abs(p[1]) < 1e5) {
        const r = (9 + 3 * Math.sin(S.time * 6)) * dpr;
        octx.strokeStyle = 'rgba(255, 230, 170, 0.85)';
        octx.lineWidth = 1.6 * dpr;
        octx.beginPath(); octx.arc(p[0], p[1], r, 0, 6.283); octx.stroke();
        octx.beginPath(); octx.arc(p[0], p[1], 2 * dpr, 0, 6.283);
        octx.fillStyle = 'rgba(255, 230, 170, 0.9)'; octx.fill();
        octx.setLineDash([4 * dpr, 6 * dpr]);
        octx.strokeStyle = 'rgba(255, 230, 170, 0.35)';
        octx.beginPath(); octx.moveTo(cx, cy); octx.lineTo(p[0], p[1]); octx.stroke();
        octx.setLineDash([]);
      }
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
      const mScale = Math.min(1, (innerWidth * 0.34) / m.w, (innerHeight * 0.3) / m.h);
      const margin = (SMALL() ? 8 : 14) * dpr;
      const mw = m.w * mScale * dpr, mh = m.h * mScale * dpr;
      const mx = W - mw - margin, my = margin;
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
