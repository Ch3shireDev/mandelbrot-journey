# Podróż w głąb zbioru Mandelbrota

Gra-eksploracja: prowadzisz świecącą iskrę po płaszczyźnie zespolonej. Im bliżej
brzegu zbioru Mandelbrota lecisz, tym bardziej świat się powiększa — skala widoku
jest zawsze proporcjonalna do odległości bohatera od brzegu, więc lot "naprzód"
w stronę zbioru to w praktyce nieskończone, płynne zanurzanie się w fraktal.

## Uruchomienie

Skrypty muszą być serwowane przez HTTP (nie przez `file://`):

```bash
python3 -m http.server 8765
```

a potem otwórz <http://localhost:8765>. Wymagana przeglądarka z WebGL2.

## Sterowanie

| Klawisz | Akcja |
|---|---|
| `W`/`↑`, `S`/`↓` | naprzód / wstecz |
| `A` `D` / `←` `→` | skręt |
| `Shift` | dopalacz |
| przytrzymanie myszy | lot w stronę kursora |
| `E`/`Q`, kółko myszy | zbliż / oddal kamerę względem trybu automatycznego |
| `[` `]` | mniej / więcej iteracji |
| `P` | zmiana palety |
| `-` `=` | gęstość pasm barw |
| `G` | blask krawędzi (estymator odległości) |
| `T` | animacja barw |
| `C` | kamera obraca się za bohaterem / stała |
| `M` | minimapa |
| `R` | jakość automatyczna / pełna rozdzielczość |
| `Backspace` | powrót na start |

## Jak to działa

- **Bez three.js** — to jeden pełnoekranowy shader fragmentów, więc wystarcza czysty
  WebGL2 bez zależności.
- **Perturbacja + rebasing.** Pozycja bohatera to orbita referencyjna liczona na CPU
  w arytmetyce *double-double* (~32 cyfry). GPU liczy tylko odchylenie
  każdego piksela od tej orbity: `dz' = (2Z + dz)·dz + dc`. Gdy `|z| < |dz|`, następuje
  "rebase" (`dz := z`, powrót na początek orbity), co eliminuje glitche.
- **Float-float w shaderze.** Samo float32 nie wystarcza tam, gdzie piksele potrzebują
  tysięcy iteracji (okolice minibrotów): błędy zaokrągleń rosną i obraz się rozjeżdża.
  Dlatego `dz` i orbita referencyjna są parami `hi + lo` (~48 bitów mantysy).
  Limit iteracji rośnie z głębokością, ale też nie spada poniżej 2× długości orbity
  bohatera, żeby przy minibrotach ekran nie zalewała czerń.
- **Estymator odległości** z pochodnej `dz/dc` służy do trzech rzeczy: ustalania
  skali widoku, ograniczania kroku bohatera (nie da się wlecieć do wnętrza) i
  świecenia filamentów przy brzegu.
- **Kolor** pochodzi z wygładzonej liczby iteracji — czyli z tego, jak szybko punkt
  ucieka do nieskończoności.
- Rozdzielczość renderu dostosowuje się automatycznie, by utrzymać płynność.

## Pliki

- `js/orbit.js` — arytmetyka double-double, orbita referencyjna, minimapa
- `js/renderer.js` — shader WebGL2 (perturbacja, paleta, estymator odległości)
- `js/game.js` — bohater, sterowanie, automatyczny zoom, HUD
