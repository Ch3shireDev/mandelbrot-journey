// ---------------------------------------------------------------------------
//  Arytmetyka double-double (~32 cyfry znaczące) + orbita referencyjna.
//
//  Pozycja bohatera trzymana jest jako para (hi, lo) liczb double, co pozwala
//  zejść z powiększeniem do ~1e-28 (zwykły double kończy się przy ~1e-14).
//  Orbita referencyjna liczona jest w double-double na CPU, a GPU liczy już
//  tylko małe odchylenia (perturbacje) w float32 — patrz shader.
// ---------------------------------------------------------------------------

const SPLIT = 134217729; // 2^27 + 1 (podział Dekkera)
let _rh = 0, _rl = 0;    // "rejestry" wyniku, żeby nie alokować w gorącej pętli

function ddAdd(ah, al, bh, bl) {
  const s = ah + bh;
  const bb = s - ah;
  const e = (ah - (s - bb)) + (bh - bb) + al + bl;
  _rh = s + e;
  _rl = e - (_rh - s);
}

function ddMul(ah, al, bh, bl) {
  const p = ah * bh;
  let t = SPLIT * ah;
  const a1 = t - (t - ah), a2 = ah - a1;
  t = SPLIT * bh;
  const b1 = t - (t - bh), b2 = bh - b1;
  const e = ((a1 * b1 - p) + a1 * b2 + a2 * b1) + a2 * b2 + (ah * bl + al * bh);
  _rh = p + e;
  _rl = e - (_rh - p);
}

/** Zamiana double-double na tekst dziesiętny z zadaną liczbą cyfr po przecinku. */
function ddToString(h, l, digits) {
  const neg = h < 0 || (h === 0 && l < 0);
  if (neg) { h = -h; l = -l; }
  let ip = Math.floor(h);
  ddAdd(h - ip, 0, l, 0);
  let fh = _rh, fl = _rl;
  if (fh < 0) { ip -= 1; ddAdd(fh, fl, 1, 0); fh = _rh; fl = _rl; }
  let s = (neg ? '-' : '') + ip + '.';
  for (let i = 0; i < digits; i++) {
    ddMul(fh, fl, 10, 0); fh = _rh; fl = _rl;
    let d = Math.floor(fh);
    if (d > 9) d = 9;
    ddAdd(fh, fl, -d, 0); fh = _rh; fl = _rl;
    if (fh < 0) { d -= 1; ddAdd(fh, fl, 1, 0); fh = _rh; fl = _rl; }
    s += d;
  }
  return s;
}

/**
 * Liczy orbitę referencyjną Z_n dla c = (cx, cy) w double-double.
 * Zapisuje Z_0..Z_L do `out` (Float32Array, 4 liczby na punkt: re_hi, im_hi,
 * re_lo, im_lo — czyli float-float, bo shader potrzebuje więcej niż float32),
 * gdzie L to indeks, w którym |Z| > 2 (ucieczka) albo maxIter.
 *
 * Zwraca { len: L, escaped, de } — de to estymator odległości od brzegu zbioru
 * (dolne ograniczenie), liczony z pochodnej dZ/dc.
 */
function computeOrbit(cxh, cxl, cyh, cyl, maxIter, out) {
  let xh = 0, xl = 0, yh = 0, yl = 0;
  let dr = 0, di = 0; // pochodna dz/dc (double wystarcza)
  out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0;
  for (let n = 0; n < maxIter; n++) {
    // pochodna: z' = 2 z z' + 1
    const ndr = 2 * (xh * dr - yh * di) + 1;
    const ndi = 2 * (xh * di + yh * dr);
    dr = ndr; di = ndi;

    // z = z^2 + c (double-double)
    ddMul(xh, xl, xh, xl); const x2h = _rh, x2l = _rl;
    ddMul(yh, yl, yh, yl); const y2h = _rh, y2l = _rl;
    ddMul(xh, xl, yh, yl); const xyh = 2 * _rh, xyl = 2 * _rl;
    ddAdd(x2h, x2l, -y2h, -y2l);
    ddAdd(_rh, _rl, cxh, cxl);
    const nxh = _rh, nxl = _rl;
    ddAdd(xyh, xyl, cyh, cyl);
    yh = _rh; yl = _rl; xh = nxh; xl = nxl;

    const k = 4 * (n + 1);
    const fx = Math.fround(xh), fy = Math.fround(yh);
    out[k] = fx; out[k + 1] = fy;
    out[k + 2] = (xh - fx) + xl; out[k + 3] = (yh - fy) + yl;

    if (xh * xh + yh * yh > 4) {
      // Uciekło. Dla dokładnego estymatora odległości iterujemy jeszcze trochę
      // w zwykłym double, aż |z| będzie duże.
      let zr = xh, zi = yh, pr = dr, pi = di;
      for (let j = 0; j < 40 && zr * zr + zi * zi < 1e20; j++) {
        const qr = 2 * (zr * pr - zi * pi) + 1;
        const qi = 2 * (zr * pi + zi * pr);
        pr = qr; pi = qi;
        const t = zr * zr - zi * zi + cxh;
        zi = 2 * zr * zi + cyh;
        zr = t;
      }
      const az = Math.hypot(zr, zi);
      const ad = Math.hypot(pr, pi);
      const de = 0.5 * az * Math.log(az) / ad;
      return { len: n + 1, escaped: true, de };
    }
  }
  return { len: maxIter, escaped: false, de: 0 };
}

/** Prosty podgląd całego zbioru do minimapy (liczony raz, w double). */
function renderMinimap(w, h, x0, x1, y0, y1) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let j = 0; j < h; j++) {
    const cy = y1 - (j + 0.5) / h * (y1 - y0);
    for (let i = 0; i < w; i++) {
      const cx = x0 + (i + 0.5) / w * (x1 - x0);
      let zr = 0, zi = 0, n = 0;
      const M = 300;
      for (; n < M && zr * zr + zi * zi < 64; n++) {
        const t = zr * zr - zi * zi + cx;
        zi = 2 * zr * zi + cy; zr = t;
      }
      const o = 4 * (j * w + i);
      if (n === M) {
        img.data[o] = 4; img.data[o + 1] = 3; img.data[o + 2] = 10;
      } else {
        const mu = n + 1 - Math.log2(Math.log(Math.hypot(zr, zi)));
        const t = Math.sqrt(Math.max(mu, 0)) * 0.35;
        img.data[o] = 40 + 120 * (0.5 + 0.5 * Math.cos(6.283 * (t + 0.0)));
        img.data[o + 1] = 40 + 110 * (0.5 + 0.5 * Math.cos(6.283 * (t + 0.15)));
        img.data[o + 2] = 70 + 150 * (0.5 + 0.5 * Math.cos(6.283 * (t + 0.3)));
      }
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}
