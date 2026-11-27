// ---------------------------------------------------------------------------
//  Renderer WebGL2: pełnoekranowy shader z perturbacją + rebasingiem.
//
//  Dla każdego piksela c = C_ref + dc liczymy tylko odchylenie dz od orbity
//  referencyjnej Z_n (z = Z_n + dz):
//        dz_{n+1} = (2 Z_n + dz_n) dz_n + dc
//  Gdy |z| < |dz| (albo orbita referencyjna się skończyła), robimy "rebase":
//  dz := z, n_ref := 0. To usuwa klasyczne glitche perturbacji.
//
//  Rebasing usuwa glitche, ale nie dodaje precyzji. W miejscach, gdzie piksele
//  potrzebują tysięcy iteracji (okolice minibrotów, spirale), błąd zaokrągleń
//  float32 w dz narasta tak, że obraz się "rozjeżdża" (połowa pikseli ma złą
//  liczbę iteracji). Dlatego dz i orbita referencyjna są trzymane jako
//  float-float (para hi + lo, ~48 bitów mantysy, prawie jak double).
//  Zwykłe float32 zostaje tylko dla wartości, które nie wpływają na trajektorię
//  (test ucieczki, pochodna do estymatora odległości).
// ---------------------------------------------------------------------------

const REF_TEX_W = 1024;
const REF_TEX_H = 32;                 // 32768 punktów orbity
const REF_STRIDE = 4;                 // na punkt: re_hi, im_hi, re_lo, im_lo
const MAX_LOOP = 30000;               // twardy limit pętli w shaderze

// Arytmetyka float-float (Dekker / Knuth). uOne == 1.0 przychodzi z uniformu,
// więc kompilator shaderów nie może "uprościć" (s - a) - b do zera i zgubić
// części lo — to częsty problem z emulowaną precyzją na GPU.
const FF_SRC = `
uniform float uOne;
vec2 twoSum(float a, float b) {
  float s = a + b;
  float v = (s - a) * uOne;
  float e = (a - (s - v) * uOne) + (b - v);
  return vec2(s, e);
}
vec2 quickTwoSum(float a, float b) {
  float s = a + b;
  float e = b - (s - a) * uOne;
  return vec2(s, e);
}
vec2 split(float a) {
  float t = a * (4097.0 * uOne);
  float hi = t - (t - a) * uOne;
  return vec2(hi, a - hi);
}
vec2 twoProd(float a, float b) {
  float p = a * b;
  vec2 as = split(a), bs = split(b);
  float e = ((as.x * bs.x - p) + as.x * bs.y + as.y * bs.x) + as.y * bs.y;
  return vec2(p, e);
}
vec2 ffAdd(vec2 a, vec2 b) {
  vec2 s = twoSum(a.x, b.x);
  return quickTwoSum(s.x, s.y + a.y + b.y);
}
vec2 ffAddF(vec2 a, float b) {
  vec2 s = twoSum(a.x, b);
  return quickTwoSum(s.x, s.y + a.y);
}
vec2 ffMul(vec2 a, vec2 b) {
  vec2 p = twoProd(a.x, b.x);
  return quickTwoSum(p.x, p.y + (a.x * b.y + a.y * b.x));
}
`;

const VERT_SRC = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uRef;
uniform int   uRefLen;
uniform int   uMaxIter;
uniform vec2  uRes;
uniform float uScale;     // jednostki świata na pół wysokości ekranu
uniform float uPx;        // rozmiar piksela w jednostkach świata
uniform vec2  uRot;       // (cos, sin) obrotu kamery
uniform vec2  uCenter;    // przybliżone centrum (tylko do testu kardioidy)
uniform float uInteriorTest;
uniform float uTime;
uniform float uDensity;
uniform float uPhase;
uniform int   uPalette;
uniform float uEdgeGlow;

out vec4 fragColor;
${FF_SRC}
// .xy = (re, im) hi, .zw = (re, im) lo
vec4 refAt(int i) { return texelFetch(uRef, ivec2(i & 1023, i >> 10), 0); }
vec2 cmul(vec2 a, vec2 b) { return vec2(a.x*b.x - a.y*b.y, a.x*b.y + a.y*b.x); }

vec3 cosPal(float t, vec3 a, vec3 b, vec3 c, vec3 d) {
  return a + b * cos(6.2831853 * (c * t + d));
}

// Klasyczny gradient "niebieski -> biały -> złoty -> czarny"
vec3 classicPal(float t) {
  t = fract(t);
  vec3 c0 = vec3(0.000, 0.027, 0.392);
  vec3 c1 = vec3(0.125, 0.420, 0.796);
  vec3 c2 = vec3(0.929, 1.000, 1.000);
  vec3 c3 = vec3(1.000, 0.667, 0.000);
  vec3 c4 = vec3(0.000, 0.008, 0.000);
  if (t < 0.16)   return mix(c0, c1, smoothstep(0.0, 1.0, t / 0.16));
  if (t < 0.42)   return mix(c1, c2, smoothstep(0.0, 1.0, (t - 0.16) / 0.26));
  if (t < 0.6425) return mix(c2, c3, smoothstep(0.0, 1.0, (t - 0.42) / 0.2225));
  if (t < 0.8575) return mix(c3, c4, smoothstep(0.0, 1.0, (t - 0.6425) / 0.215));
  return mix(c4, c0, smoothstep(0.0, 1.0, (t - 0.8575) / 0.1425));
}

vec3 palette(float t) {
  if (uPalette == 0) return classicPal(t);
  if (uPalette == 1) return cosPal(t, vec3(0.5), vec3(0.5), vec3(1.0), vec3(0.00, 0.10, 0.20));
  if (uPalette == 2) return cosPal(t, vec3(0.5), vec3(0.5), vec3(1.0, 1.0, 0.5), vec3(0.80, 0.90, 0.30));
  if (uPalette == 3) return cosPal(t, vec3(0.5, 0.3, 0.6), vec3(0.5, 0.4, 0.4), vec3(1.0), vec3(0.30, 0.20, 0.20));
  return cosPal(t, vec3(0.55, 0.4, 0.3), vec3(0.45, 0.35, 0.3), vec3(1.0), vec3(0.0, 0.08, 0.15));
}

vec3 interiorColor(vec2 z) {
  float g = 0.5 + 0.5 * sin(uTime * 0.6 + length(z) * 6.0);
  return vec3(0.010, 0.008, 0.025) + 0.018 * g * vec3(0.4, 0.3, 1.0);
}

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / (0.5 * uRes.y);
  p = vec2(p.x * uRot.x - p.y * uRot.y, p.x * uRot.y + p.y * uRot.x);
  vec2 dc = p * uScale;

  // Szybki test głównej kardioidy i koła okresu 2 (tylko przy małym powiększeniu)
  if (uInteriorTest > 0.5) {
    vec2 c = uCenter + dc;
    float xq = c.x - 0.25;
    float q = xq * xq + c.y * c.y;
    if (q * (q + xq) < 0.25 * c.y * c.y || (c.x + 1.0) * (c.x + 1.0) + c.y * c.y < 0.0625) {
      fragColor = vec4(interiorColor(vec2(0.0)), 1.0);
      return;
    }
  }

  // dz jako float-float: (re_hi, re_lo) i (im_hi, im_lo)
  vec2 dzr = vec2(0.0), dzi = vec2(0.0);
  vec2 z = vec2(0.0);     // z w zwykłym float (do ucieczki i pochodnej)
  vec2 der = vec2(0.0);   // dz/dc przeskalowane przez rozmiar piksela
  int m = 0;
  int n = 0;
  bool escaped = false;
  float r2 = 0.0;

  for (int i = 0; i < ${MAX_LOOP}; i++) {
    if (i >= uMaxIter) break;
    vec4 Z = refAt(m);
    vec2 zr = ffAdd(Z.xz, dzr), zi = ffAdd(Z.yw, dzi);
    z = vec2(zr.x, zi.x);
    r2 = dot(z, z);
    if (r2 > 65536.0) { escaped = true; n = i; break; }
    // rebase gdy |z| < |dz|; porównanie po przeskalowaniu, bo przy głębokim
    // zoomie |dz|^2 schodzi poniżej zakresu float32 (1e-38) i zeruje się
    float big = max(max(abs(z.x), abs(z.y)), max(abs(dzr.x), abs(dzi.x)));
    if (big > 0.0) {
      vec2 zs = z / big, ds = vec2(dzr.x, dzi.x) / big;
      if (dot(zs, zs) < dot(ds, ds)) { dzr = zr; dzi = zi; Z = vec4(0.0); m = 0; }
    }
    der = 2.0 * cmul(z, der) + vec2(uPx, 0.0);
    // dz = (2Z + dz) * dz + dc   (wszystko w float-float)
    vec2 ar = ffAdd(2.0 * Z.xz, dzr), ai = ffAdd(2.0 * Z.yw, dzi);
    vec2 nr = ffAdd(ffMul(ar, dzr), -ffMul(ai, dzi));
    vec2 ni = ffAdd(ffMul(ar, dzi), ffMul(ai, dzr));
    dzr = ffAddF(nr, dc.x);
    dzi = ffAddF(ni, dc.y);
    m++;
    if (m >= uRefLen) {                                         // koniec referencji
      vec4 E = refAt(m);
      dzr = ffAdd(E.xz, dzr); dzi = ffAdd(E.yw, dzi); m = 0;
    }
  }

  if (!escaped) {
    fragColor = vec4(interiorColor(z), 1.0);
    return;
  }

  // Wygładzona liczba iteracji — to ona daje ciągłe przejścia barw
  float mu = float(n) - log2(log2(r2)) + 4.0;
  // mu^0.8: przy małym zoomie łagodne przejścia, w głębi (tysiące iteracji)
  // nadal wiele pasm barw na ekranie
  float t = pow(max(mu, 0.0), 0.8) * uDensity + uPhase;
  vec3 col = palette(t);

  // Estymator odległości w pikselach — niezależny od skali, więc daje
  // spójne cieniowanie na każdej głębokości
  float lz = sqrt(r2);
  float de = 0.5 * lz * log(lz) / max(length(der), 1e-30);
  float lde = log2(max(de, 1e-3));
  col *= 0.8 + 0.2 * smoothstep(-1.0, 5.0, lde);              // lekka głębia przy brzegu
  // świecące filamenty: kolor palety przesunięty w ciepłą, jasną stronę
  vec3 glow = mix(vec3(1.0, 0.93, 0.75), palette(t + 0.5), 0.25) * 1.15;
  float edge = exp(-de * 0.8);
  col = mix(col, glow, edge * uEdgeGlow);

  // lekka winieta
  vec2 uv = gl_FragCoord.xy / uRes - 0.5;
  col *= 1.0 - 0.35 * dot(uv, uv) * 1.6;

  fragColor = vec4(col, 1.0);
}`;

class MandelbrotRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('Twoja przeglądarka nie obsługuje WebGL2.');
    this.gl = gl;

    this.prog = this._program(VERT_SRC, FRAG_SRC);
    gl.useProgram(this.prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, REF_TEX_W, REF_TEX_H, 0, gl.RGBA, gl.FLOAT, null);

    this.u = {};
    for (const name of ['uRef', 'uRefLen', 'uMaxIter', 'uRes', 'uScale', 'uPx', 'uRot', 'uCenter',
      'uInteriorTest', 'uTime', 'uDensity', 'uPhase', 'uPalette', 'uEdgeGlow', 'uOne']) {
      this.u[name] = gl.getUniformLocation(this.prog, name);
    }
    gl.uniform1i(this.u.uRef, 0);
  }

  _program(vs, fs) {
    const gl = this.gl;
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  /** Wgrywa orbitę referencyjną (Z_0..Z_len, po REF_STRIDE floatów na punkt) do tekstury. */
  uploadOrbit(data, len) {
    const gl = this.gl;
    const rows = Math.min(REF_TEX_H, Math.ceil((len + 1) / REF_TEX_W));
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, REF_TEX_W, rows, gl.RGBA, gl.FLOAT, data, 0);
  }

  resize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  draw(p) {
    const gl = this.gl;
    const w = this.canvas.width, h = this.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    const u = this.u;
    gl.uniform1f(u.uOne, 1.0);
    gl.uniform1i(u.uRefLen, p.refLen);
    gl.uniform1i(u.uMaxIter, p.maxIter);
    gl.uniform2f(u.uRes, w, h);
    gl.uniform1f(u.uScale, p.scale);
    gl.uniform1f(u.uPx, p.scale / (0.5 * h));
    gl.uniform2f(u.uRot, Math.cos(p.angle), Math.sin(p.angle));
    gl.uniform2f(u.uCenter, p.cx, p.cy);
    gl.uniform1f(u.uInteriorTest, p.scale > 1e-3 ? 1 : 0); // c w float32: dokładne tylko przy małym zoomie
    gl.uniform1f(u.uTime, p.time);
    gl.uniform1f(u.uDensity, p.density);
    gl.uniform1f(u.uPhase, p.phase);
    gl.uniform1i(u.uPalette, p.palette);
    gl.uniform1f(u.uEdgeGlow, p.edgeGlow);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
