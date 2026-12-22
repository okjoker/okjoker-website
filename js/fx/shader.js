/* ==========================================================================
   js/fx/shader.js — "the noise floor of a SOC"

   One full-screen fragment shader on <canvas id="fx-shader">, drawn with raw
   WebGL2 (WebGL1 fallback). Everything you see in the background is computed
   per pixel, every frame, from a handful of uniforms:

     aurora     domain-warped FBM (iq-style, 2 warp levels) → nebula + ribbons
     dot grid   pixel-aligned "sensor" dots; lit by the pointer, the radar
                sweep, the aurora and random pings
     pointer    a soft light that trails the cursor; the flow swirls around it
     ripples    up to 8 shockwaves (refraction ring + chromatic bright ring)
     scroll     velocity stretches the flow vertically; position = parallax
     theme      dark (additive glow on near-black) ↔ light (watercolor washes
                multiplied onto paper), cross-faded by u_mode.x
     alert      crimson palette, faster flow, pulsing vignette, scanlines

   JS owns all *time*: clocks are integrated here with clamped dt, so changing
   speeds (red alert) never makes the field jump and a hidden tab resumes
   exactly where it stopped. JS also smooths every input (pointer, scroll,
   palette, theme, alert) and uploads the results as a few vec4s.

   The canvas renders at a fraction of CSS resolution and the browser
   stretches it (the image is soft by nature). Quality adapts to frame time.

   Debug:  ?gl=1 forces WebGL1, ?gl=0 forces the CSS fallback.
           okj.modules.shader.info() / getScale() / setScale(n | null)
   ========================================================================== */

const SECTIONS = ['top', 'work', 'projects', 'education', 'contact'];

// Palettes, per section: [base, c1, c2, c3, c4]
//   dark:  base, mint (ribbon core), teal (ribbon body), violet (folds), deep blue (nebula)
//   light: paper, green (wash), teal (wash), violet (wash), slate (shadow wash)
const PALETTES = {
    dark: {
        top:       ['#06080a', '#7fc8a9', '#2fb9a0', '#9b87ff', '#1b2a4a'],
        work:      ['#05080b', '#74c9b8', '#26aab9', '#8193ff', '#152a4e'],
        projects:  ['#07070c', '#86c7b0', '#2fb39f', '#ad8bff', '#251f4f'],
        education: ['#050909', '#8fd6b2', '#3cbf94', '#8aa6ff', '#12323f'],
        contact:   ['#08070b', '#9cd6b6', '#2fb9a0', '#c28cff', '#2a1f4a'],
    },
    light: {
        top:       ['#f4f2ec', '#2c7a5b', '#2f8a83', '#5b47d6', '#4a6a96'],
        work:      ['#f3f2ec', '#2a7a68', '#2b7f98', '#4f5fd6', '#3f6a98'],
        projects:  ['#f4f1ec', '#2c7a5b', '#368a76', '#6a48d6', '#5a4a96'],
        education: ['#f3f3ec', '#2f8a5a', '#2f8a83', '#4f6ad6', '#3a6a78'],
        contact:   ['#f5f1ec', '#2c7a5b', '#2f8a83', '#7a4ad0', '#6a4a88'],
    },
    alert: {
        dark:  ['#0b0507', '#ff5c7a', '#d6304f', '#ff8a5c', '#3a0b18'],
        light: ['#f6efec', '#d43a57', '#b02a45', '#d9702f', '#8a2a3a'],
    },
};

// Resolution tiers (canvas px per CSS px). devicePixelRatio is ignored on purpose.
const TIERS = [0.25, 0.33, 0.4, 0.5, 0.6];
const MAX_PIXELS = 1.3e6;           // hard cap on drawing-buffer size, any tier
const RIPPLES = 8;
const GRID_CSS = 28;                // dot pitch in CSS px
const OFF = 3e4;                    // "off-screen" sweep position (fits mediump)

/* ---------- shaders ---------- */

const VERT = (gl2) => (gl2
    ? '#version 300 es\nin vec2 a_pos;\nvoid main() { gl_Position = vec4(a_pos, 0.0, 1.0); }\n'
    : 'attribute vec2 a_pos;\nvoid main() { gl_Position = vec4(a_pos, 0.0, 1.0); }\n');

const FRAG_HEAD = (gl2, precision) => (gl2
    ? `#version 300 es\nprecision ${precision} float;\nout vec4 o_color;\n#define OUTCOLOR o_color\n`
    : `precision ${precision} float;\n#define OUTCOLOR gl_FragColor\n`);

const FRAG_BODY = /* glsl */ `
// packed uniforms (fewer slots for old WebGL1 devices)
uniform vec4 u_view;   // xy: drawing buffer px, z: canvas px per CSS px, w: noise unit (CSS px)
uniform vec4 u_clock;  // x: wall time s, y: flow clock, z: radar sweep y (CSS px from top), w: power-on sweep y
uniform vec4 u_mode;   // x: theme 0 dark..1 light, y: alert 0..1, z: motion 0/1, w: dot pitch (canvas px)
uniform vec4 u_mouse;  // xy: smoothed pointer (CSS px, y up), z: presence 0..1, w: speed 0..1
uniform vec4 u_move;   // xy: pointer velocity (normalized), z: scroll velocity -1..1, w: scroll offset (CSS px)
uniform vec4 u_rip[8]; // xy: center (CSS px, y up), z: age 0..1 (>= 1 idle), w: strength (< 0 = detection)
uniform vec3 u_pd[5];  // dark palette:  base, mint, teal, violet, deep
uniform vec3 u_pl[5];  // light palette: paper, green, teal, violet, slate

#define RES    u_view.xy
#define SCALE  u_view.z
#define UNIT   u_view.w
#define TIME   u_clock.x
#define FLOW   u_clock.y
#define SCAN   u_clock.z
#define INTRO  u_clock.w
#define THEME  u_mode.x
#define ALERT  u_mode.y
#define MOTION u_mode.z
#define GRID   u_mode.w

// hash without sine (Dave Hoskins): stable across GPUs, no sin() precision issues
float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}

// value noise, one and two channels (the two-channel version shares the lattice math)
float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
               mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec2 vnoise2(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash22(i), hash22(i + vec2(1.0, 0.0)), u.x),
               mix(hash22(i + vec2(0.0, 1.0)), hash22(i + vec2(1.0, 1.0)), u.x), u.y);
}

// fractal sums; each octave is rotated so the lattice never lines up
const mat2 OCT = mat2(1.6, 1.2, -1.2, 1.6);
float fbm(vec2 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = OCT * p + vec2(1.7, 9.2); a *= 0.5; }
    return s;
}
vec2 fbm2(vec2 p) {
    vec2 s = vec2(0.0);
    float a = 0.5;
    for (int i = 0; i < 4; i++) { s += a * vnoise2(p); p = OCT * p + vec2(8.3, 2.8); a *= 0.5; }
    return s;
}

void main() {
    vec2 frag = gl_FragCoord.xy;
    vec2 view = RES / SCALE;              // viewport in CSS px
    vec2 css = frag / SCALE;              // this pixel in CSS px (y up)
    float yTop = view.y - css.y;          // CSS px from the top edge
    vec2 uv = frag / RES;

    /* ---- shockwaves: a refraction band that bends everything + a thin chromatic ring ---- */
    vec2 disp = vec2(0.0);
    vec3 ring = vec3(0.0);
    float ringDet = 0.0, front = 0.0;
    for (int i = 0; i < 8; i++) {
        vec4 rp = u_rip[i];
        if (rp.z >= 1.0) continue;
        float det = step(rp.w, 0.0);                         // detection: smaller, alert-tinted
        float s = abs(rp.w);
        float a = rp.z;
        float ia = 1.0 - a;
        float R = mix(560.0, 150.0, det) * (0.6 + 0.4 * s) * (1.0 - ia * ia * ia);
        vec2 d = css - rp.xy;
        float dist = length(d) + 0.001;
        float x = dist - R;
        float fade = ia * ia * min(s, 1.5);
        float w = mix(48.0, 22.0, det);
        float g = exp(-x * x / (w * w));
        disp += (d / dist) * (x / w) * g * fade * mix(28.0, 12.0, det);
        float tw = 1.6 + 3.0 * a;
        vec3 xs = vec3(x - 1.3, x, x + 1.3);                 // outer edge, core, inner edge
        vec3 rr = exp(-xs * xs / (tw * tw)) * fade;
        ring += rr * (1.0 - det);
        ringDet += rr.y * det;
        front += g * fade * (1.0 - 0.5 * det);
    }

    /* ---- pointer: swirl the flow around it and drag a wake behind it ---- */
    vec2 mp = u_mouse.xy;
    float pres = u_mouse.z;
    vec2 dm = css - mp;
    float md = length(dm);
    float near = exp(-md * md / 62500.0) * pres;           // ~250 CSS px
    float ang = near * (0.55 + 1.3 * u_mouse.w);
    float ca = cos(ang), sa = sin(ang);
    vec2 cssW = mp + mat2(ca, sa, -sa, ca) * dm - u_move.xy * near * 80.0 + disp;

    /* ---- flow domain: scroll stretch (about the viewport center) + parallax ---- */
    float sv = u_move.z;
    vec2 p = cssW / UNIT;
    float cy = 0.5 * view.y / UNIT;
    p.y = cy + (p.y - cy) / (1.0 + 1.7 * abs(sv));
    p.y -= u_move.w * 0.06 / UNIT;
    float T = FLOW;
    p += vec2(0.011, 0.004) * T;

    /* ---- domain-warped fbm: f(p + k·r(p + k·q(p))) ---- */
    vec2 q = fbm2(p + vec2(0.0, 0.03 * T)) - 0.5;
    vec2 r = fbm2(p + 3.0 * q + vec2(1.7, 9.2) + vec2(0.021, -0.017) * T) - 0.5;
    float f = fbm(p + 3.4 * r + vec2(8.3, 2.8) + 0.01 * T);
    float lr = length(r), lq = length(q);

    /* ---- dark: additive glow on near-black ---- */
    vec3 bgD = u_pd[0], m1 = u_pd[1], m2 = u_pd[2], m3 = u_pd[3], m4 = u_pd[4];
    float hz = smoothstep(-0.07, 0.07, q.x - q.y + 0.5 * r.y);   // large hue zones: teal <-> violet
    float neb = smoothstep(0.42, 0.86, f);
    float iso = abs(f - 0.58 + 0.08 * q.x);
    float core = exp(-iso * 90.0);                                // crisp filament
    float halo = exp(-iso * 15.0);                                // soft glow around it
    float zone = smoothstep(0.06, 0.30, lr);                      // ribbons only where the warp is strong
    float torch = 1.0 + 1.1 * near;                               // the pointer "lights" the field
    vec3 colD = mix(bgD, mix(m4, m4 * 0.6 + m3 * 0.18, hz), neb * 0.9);
    vec3 tint = mix(m2, m3, hz);
    colD += tint * neb * neb * 0.16 * torch;
    colD += (tint * halo * 0.075 + mix(tint, m1, 0.75) * core * 0.17) * zone * torch;
    float ribGlow = (core + 0.4 * halo) * zone;

    /* ---- light: watercolor washes multiplied onto paper ---- */
    vec3 paper = u_pl[0];
    float wash = smoothstep(0.42, 0.82, f);
    float pool = exp(-abs(f - 0.55) * 50.0) * zone;               // pigment pools at wash edges
    vec3 pig = mix(u_pl[1], u_pl[3], hz);
    pig = mix(pig, u_pl[2], 0.35 * (1.0 - hz) * smoothstep(0.1, 0.4, lq));
    pig = mix(pig, u_pl[4], 0.3 * smoothstep(0.2, 0.5, lr));
    float dens = wash * 0.19 + pool * 0.09 + near * 0.06;
    vec3 colL = paper * mix(vec3(1.0), pig, clamp(dens, 0.0, 0.4));

    /* ---- sensor dot grid (pixel-aligned; shockwaves bend it) ---- */
    float G = GRID;
    vec2 gp = vec2(frag.x, RES.y - frag.y) - 0.5 + vec2(disp.x, -disp.y) * SCALE;
    vec2 gq = gp - floor(G * 0.5) + 0.5 * G;
    vec2 cell = floor(gq / G);
    vec2 fd = gq - cell * G - 0.5 * G;
    vec2 an = fd * vec2(1.0, 1.0 / (1.0 + 3.5 * abs(sv)));   // scroll streaks
    float dotv = exp(-dot(an, an) * 1.3);
    float dh = hash12(cell + 11.0);
    float prox = smoothstep(220.0, 0.0, md) * pres;
    float scanD = SCAN - yTop;                                // > 0: already swept
    float trail = step(0.0, scanD) * exp(-scanD / 170.0);
    float sline = exp(-scanD * scanD / 3.0);
    float ping = pow(max(0.0, sin(TIME * (0.45 + dh) + dh * 37.0)), 40.0) * step(0.86, dh) * MOTION;
    float lit = 0.6 + 1.2 * ribGlow + 2.6 * prox * prox + 2.2 * trail + 1.8 * ping + 3.0 * front;
    float dotA = dotv * lit;
    colD += mix(m1, vec3(0.86, 0.96, 0.92), 0.35) * dotA * 0.12;
    vec3 ink = mix(vec3(0.067, 0.075, 0.082), u_pl[1] * 0.6, 0.25);
    colL = mix(colL, ink, clamp(dotA * 0.11, 0.0, 0.6));

    /* ---- radar sweep line ---- */
    float sweep = (sline * 0.10 + trail * 0.022) * MOTION;
    colD += m1 * sweep;
    colL = mix(colL, u_pl[1], sweep * 0.6);

    /* ---- pointer light + shockwave rings ---- */
    vec3 alertD = vec3(1.0, 0.36, 0.48), alertL = vec3(0.83, 0.23, 0.34);
    colD += m1 * near * 0.05;
    // shockwave ring in the theme accents (alert remaps them to crimson/ember):
    // a hot accent core, accent on the outer edge, accent-2 on the inner edge
    colD += mix(m1, vec3(1.0), 0.15) * ring.y * 0.45 + m1 * ring.x * 0.45 + m3 * ring.z * 0.14
          + m2 * front * 0.035 + alertD * ringDet * 0.55;
    colL *= 1.0 - ((1.0 - u_pl[1]) * (ring.y * 0.42 + ring.x * 0.22) + (1.0 - u_pl[3]) * ring.z * 0.26);
    colL = mix(colL, alertL, clamp(ringDet * 0.5, 0.0, 1.0));

    /* ---- vignette, red-alert pulse + scanlines ---- */
    vec2 vq = (uv - 0.5) * vec2(view.x / view.y, 1.0);
    float vd = length(vq) / length(vec2(0.5 * view.x / view.y, 0.5));
    float vig = smoothstep(1.05, 0.3, vd);
    float pulse = 0.5 + 0.5 * sin(TIME * 3.4) * MOTION;
    colD *= mix(0.5, 1.0, vig);
    colD += alertD * ALERT * (1.0 - vig) * (0.05 + 0.10 * pulse);
    colL *= mix(0.93, 1.0, vig);
    colL = mix(colL, alertL, ALERT * (1.0 - vig) * (0.06 + 0.10 * pulse));
    float per = max(6.0, 3.2 / SCALE);
    float sl = 0.5 + 0.5 * cos(6.2831853 * (yTop / per - TIME * 0.8 * MOTION));
    colD *= 1.0 - ALERT * 0.16 * sl;
    colL *= 1.0 - ALERT * 0.05 * sl;

    /* ---- power-on sweep: reveals the scene top-down once boot finishes ---- */
    float rev = 1.0 - smoothstep(INTRO - 120.0, INTRO, yTop);
    colD = mix(bgD * mix(0.5, 1.0, vig), colD, rev);
    colL = mix(paper * mix(0.93, 1.0, vig), colL, rev);
    float il = exp(-(INTRO - yTop) * (INTRO - yTop) / 4.0);
    colD += m1 * il * 0.22;
    colL = mix(colL, u_pl[1], il * 0.5);

    /* ---- theme cross-fade + grain (film grain in dark, static paper tooth in light) ---- */
    vec3 col = mix(colD, colL, THEME);
    float gA = hash12(frag + fract(floor(TIME * 24.0) * 0.618034) * 517.0);
    float gS = hash12(frag * 1.37 + 7.0);
    col += (mix(gA, gS, THEME) - 0.5) * mix(0.035, 0.022, THEME);
    OUTCOLOR = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

/* ---------- helpers ---------- */

function hexToRgb(h) {
    const n = parseInt(h.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function paletteArray(list) {
    return new Float32Array(list.flatMap(hexToRgb));
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/* ---------- module ---------- */

export default function init(ctx) {
    const canvas = document.getElementById('fx-shader');
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const root = document.documentElement;
    const glFlag = new URLSearchParams(location.search).get('gl'); // '1' → WebGL1, '0' → fallback

    layerSafetyNet(canvas);

    /* ----- GL state (declared before any fail() path: fail() stops the loop) ----- */
    let gl = null;
    let isGL2 = false;
    let software = false;
    let precision = 'highp';
    let prog = null;
    let U = null;
    let lost = false;
    let running = false, raf = 0, lastNow = 0;

    if (glFlag === '0') return fail('disabled by ?gl=0');
    gl = createContext();
    if (!gl) return fail('WebGL unavailable');
    // The time/flow clocks and the grain hash need 32-bit floats: on GPUs without
    // fragment highp (old WebGL1 only) they overflow fp16 (NaN grain, blocky aurora).
    {
        const hp = gl.getShaderPrecisionFormat && gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
        if (!hp || !(hp.precision > 0)) return fail('no highp float in fragment shaders');
    }
    if (!buildProgram()) return fail('shader compile/link failed');

    /* ----- palettes (preallocated; lerped in place every frame) ----- */
    const palDark = SECTIONS.map((s) => paletteArray(PALETTES.dark[s]));
    const palLight = SECTIONS.map((s) => paletteArray(PALETTES.light[s]));
    const alertDark = paletteArray(PALETTES.alert.dark);
    const alertLight = paletteArray(PALETTES.alert.light);
    const curD = palDark[0].slice(), curL = palLight[0].slice();   // section-smoothed
    const outD = new Float32Array(15), outL = new Float32Array(15);  // + alert mix → uploaded
    let section = 0;

    /* ----- state ----- */
    const capMs = (ctx.lowPower || software) ? 1000 / 30 : 0;     // 30fps cap on weak devices
    const initialTier = software ? 0 : ctx.lowPower ? 1 : 3;
    let tier = initialTier;
    let pinnedScale = 0;               // setScale(n) pins; 0 = adaptive
    let viewW = 1, viewH = 1, rectL = 0, rectT = 0;
    let effScale = TIERS[tier], grid = 14, unit = 700;

    let time = 0, flowT = 0, scanPhase = 0.62;                      // first sweep a few s after load
    let themeVal = ctx.theme === 'light' ? 1 : 0, themeFrom = themeVal, themeTo = themeVal, themeT = 1;
    let alertTarget = ctx.alert ? 1 : 0, alertAmt = alertTarget;
    let mx = 0, my = 0, pres = 0, mvx = 0, mvy = 0;
    let sv = 0;
    // power-on: 'wait' until boot finishes, then a sweep reveals the scene
    let introState = ctx.fx ? 'wait' : 'done', introStart = 0;
    const INTRO_DUR = 1.5;

    const rip = new Float32Array(RIPPLES * 4);
    const ripStart = new Float64Array(RIPPLES);
    const ripLife = new Float32Array(RIPPLES);
    const ripStr = new Float32Array(RIPPLES);
    for (let i = 0; i < RIPPLES; i++) rip[i * 4 + 2] = 1;

    // adaptive quality
    let ema = 16.7, over = 0, under = 0, recov = 0, cool = 2000;
    let verifyFrom = -1, verifyEma = 0, noDownUntil = 0, failedDowns = 0;
    const lockUntil = new Float64Array(TIERS.length);
    const lockDur = new Float64Array(TIERS.length).fill(15000);

    snapPalette();
    measure();
    applySize();

    /* ----- events ----- */
    ctx.on('ripple', (d) => addRipple(d && d.x, d && d.y, d && d.strength != null ? +d.strength : 1, false));
    ctx.on('detection', (d) => addRipple(d && d.x, d && d.y, 1, true));
    ctx.on('theme', (d) => {
        themeTo = (d && d.theme ? d.theme : ctx.theme) === 'light' ? 1 : 0;
        themeFrom = themeVal;
        themeT = 0;
        if (!running) { themeVal = themeTo; themeT = 1; drawStatic(); }
    });
    ctx.on('alert', (d) => {
        alertTarget = (d ? !!d.on : ctx.alert) ? 1 : 0;
        if (!running) { alertAmt = alertTarget; drawStatic(); }
    });
    ctx.on('section', (d) => {
        const i = SECTIONS.indexOf(d && d.id);
        if (i < 0 || i === section) return;
        section = i;
        if (!running) { snapPalette(); drawStatic(); }
    });
    ctx.on('fx', (d) => {
        if (d && d.on) {
            if (introState === 'wait') introState = 'done';
            startLoop();
        } else {
            introState = 'done';
            stopLoop();
            drawStatic();
        }
    });
    ctx.bootDone.then(() => {
        if (introState !== 'wait') return;
        if (ctx.fx) { introState = 'run'; introStart = time; } else introState = 'done';
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) pauseLoop();
        else if (ctx.fx) startLoop();
    });

    let resizeTimer = 0;
    const scheduleResize = () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(onResize, 120);
    };
    window.addEventListener('resize', scheduleResize, { passive: true });
    if ('ResizeObserver' in window) new ResizeObserver(scheduleResize).observe(canvas);

    canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();          // tells the browser we want it back
        lost = true;
        pauseLoop();
    });
    canvas.addEventListener('webglcontextrestored', () => {
        lost = false;
        if (!buildProgram()) { fail('could not rebuild after context restore'); return; }
        applySize();
        if (ctx.fx && !document.hidden) startLoop(); else drawStatic();
    });

    /* ----- go ----- */
    if (ctx.fx) startLoop();
    else drawStatic();

    return {
        getScale: () => effScale,
        setScale(n) {
            pinnedScale = n > 0 ? clamp(+n, 0.1, 1) : 0;
            if (!pinnedScale) tier = closestTier(effScale);
            applySize();
            redraw();
            return effScale;
        },
        info: () => ({
            webgl: isGL2 ? 2 : 1, precision, software, scale: effScale, tier, pinned: !!pinnedScale,
            frameMs: +ema.toFixed(2), cap: capMs ? 30 : 0, running, size: [canvas.width, canvas.height],
        }),
    };

    /* ================= internals ================= */

    function fail(reason) {
        console.warn(`[okj shader] ${reason}; using the CSS background.`);
        root.classList.add('no-webgl');
        canvas.style.display = 'none';
        stopLoop();
        return null;
    }

    function createContext() {
        // alpha:true on purpose: alpha:false makes ANGLE emulate an RGB backbuffer and
        // read it back every frame ("GPU stall due to ReadPixels"). The shader writes
        // alpha = 1 everywhere, so the result is identical and opaque.
        const attrs = {
            alpha: true, antialias: false, depth: false, stencil: false,
            premultipliedAlpha: true, preserveDrawingBuffer: false,
            failIfMajorPerformanceCaveat: true,
        };
        const tryGet = () => {
            let c = null;
            if (glFlag !== '1') {
                try { c = canvas.getContext('webgl2', attrs); } catch (e) { c = null; }
                if (c) { isGL2 = true; return c; }
            }
            try { c = canvas.getContext('webgl', attrs) || canvas.getContext('experimental-webgl', attrs); } catch (e) { c = null; }
            isGL2 = false;
            return c;
        };
        let c = tryGet();
        if (!c) {
            // Only a software rasterizer is available: still draw, but cheaply.
            attrs.failIfMajorPerformanceCaveat = false;
            c = tryGet();
            software = !!c;
        }
        return c;
    }

    function compile(type, src) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
            const log = (gl.getShaderInfoLog(sh) || '').trim().split('\n').slice(0, 3).join(' | ');
            console.warn(`[okj shader] ${type === gl.VERTEX_SHADER ? 'vertex' : 'fragment'} shader: ${log}`);
            gl.deleteShader(sh);
            return null;
        }
        return sh;
    }

    function buildProgram() {
        const hp = gl.getShaderPrecisionFormat && gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
        precision = hp && hp.precision > 0 ? 'highp' : 'mediump';
        if (precision !== 'highp') return false;   // see the highp check in init
        const vs = compile(gl.VERTEX_SHADER, VERT(isGL2));
        const fs = vs && compile(gl.FRAGMENT_SHADER, FRAG_HEAD(isGL2, precision) + FRAG_BODY);
        if (!vs || !fs) return false;
        prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.bindAttribLocation(prog, 0, 'a_pos');
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
            console.warn(`[okj shader] link: ${(gl.getProgramInfoLog(prog) || '').trim().slice(0, 200)}`);
            return false;
        }
        gl.detachShader(prog, vs);
        gl.detachShader(prog, fs);
        gl.deleteShader(vs);
        gl.deleteShader(fs);

        // one oversized triangle covers the screen (no diagonal seam, 3 vertices)
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.useProgram(prog);
        gl.disable(gl.DITHER);

        U = {};
        for (const n of ['u_view', 'u_clock', 'u_mode', 'u_mouse', 'u_move', 'u_rip', 'u_pd', 'u_pl']) {
            U[n] = gl.getUniformLocation(prog, n);
        }
        return true;
    }

    /* ----- sizing ----- */

    function measure() {
        const r = canvas.getBoundingClientRect();
        const styled = getComputedStyle(canvas).position !== 'static';
        if (styled && r.width > 0 && r.height > 0) {
            viewW = r.width; viewH = r.height; rectL = r.left; rectT = r.top;
        } else {
            viewW = root.clientWidth || window.innerWidth; viewH = window.innerHeight; rectL = 0; rectT = 0;
        }
        // Noise scale follows the *screen*, not the window, so resizing the window
        // (or a mobile URL bar collapsing) reveals more/less field instead of zooming it.
        const scr = Math.max(screen.width || viewW, screen.height || viewH, viewW, viewH);
        unit = clamp(scr * 0.42, 380, 1000);
    }

    function applySize() {
        if (!gl) return;
        let s = pinnedScale || TIERS[tier];
        if (viewW * viewH * s * s > MAX_PIXELS) s = Math.sqrt(MAX_PIXELS / (viewW * viewH));
        const bw = Math.max(1, Math.round(viewW * s));
        const bh = Math.max(1, Math.round(viewH * s));
        if (canvas.width !== bw) canvas.width = bw;
        if (canvas.height !== bh) canvas.height = bh;
        effScale = bw / viewW;
        grid = Math.max(4, Math.round(GRID_CSS * effScale));
        gl.viewport(0, 0, bw, bh);
    }

    function onResize() {
        measure();
        applySize();
        cool = Math.max(cool, 800);
        redraw();
    }

    function setTier(t) {
        tier = clamp(t, 0, TIERS.length - 1);
        applySize();
    }

    function closestTier(s) {
        let best = 0;
        for (let i = 1; i < TIERS.length; i++) if (Math.abs(TIERS[i] - s) < Math.abs(TIERS[best] - s)) best = i;
        return best;
    }

    /* ----- loop ----- */

    function startLoop() {
        if (lost || document.hidden || !ctx.fx) return;
        running = true;
        if (!raf) { lastNow = 0; cool = Math.max(cool, 1000); raf = requestAnimationFrame(frame); }
    }
    function pauseLoop() {          // hidden tab / lost context: keep `running` intent via ctx.fx
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
    }
    function stopLoop() {
        running = false;
        pauseLoop();
    }

    function frame(now) {
        raf = requestAnimationFrame(frame);
        if (!lastNow) { lastNow = now; step(0); draw(1); return; }
        const elapsed = now - lastNow;
        if (capMs && elapsed < capMs - 4) return;                  // 30fps cap: skip this vsync
        lastNow = now;
        const dtMs = Math.min(Math.max(elapsed, 0), 100);         // clamp stalls (no time jumps)
        step(dtMs / 1000);
        adapt(dtMs, now);
        draw(1);
    }

    function redraw() {
        if (running && raf) draw(1); else drawStatic();
    }

    function drawStatic() {
        // fx off: everything at its resting state, one frame, no motion
        themeVal = themeTo; themeT = 1;
        alertAmt = alertTarget;
        snapPalette();
        pres = 0; mvx = mvy = 0; sv = 0;
        for (let i = 0; i < RIPPLES; i++) { ripStr[i] = 0; rip[i * 4 + 2] = 1; rip[i * 4 + 3] = 0; }
        draw(0);
    }

    /* ----- per-frame state integration (no allocations) ----- */

    function step(dt) {
        time = (time + dt) % 3600;

        // alert + flow speed (integrated, so speed changes never jump the field)
        alertAmt += (alertTarget - alertAmt) * (1 - Math.exp(-dt / (alertTarget > alertAmt ? 0.35 : 0.8)));
        flowT = (flowT + dt * (1 + 1.6 * alertAmt)) % 20000;
        scanPhase = (scanPhase + dt / (9 - 4 * alertAmt)) % 1;

        // theme: ease-out over ~600ms
        if (themeT < 1) {
            themeT = Math.min(1, themeT + dt / 0.6);
            const e = 1 - Math.pow(1 - themeT, 4);
            themeVal = themeFrom + (themeTo - themeFrom) * e;
        }

        // palette drift toward the active section, then the alert mix
        const kp = 1 - Math.exp(-dt / 1.4);
        const tD = palDark[section], tL = palLight[section];
        for (let i = 0; i < 15; i++) {
            curD[i] += (tD[i] - curD[i]) * kp;
            curL[i] += (tL[i] - curL[i]) * kp;
        }
        mixAlert();

        // pointer: smoothed position, velocity, presence
        const p = ctx.pointer;
        const active = p.inside && (p.type === 'touch' ? p.down : true);
        if (active) {
            const tx = p.x - rectL, ty = viewH - (p.y - rectT);
            if (pres < 0.02) { mx = tx; my = ty; }
            const k = 1 - Math.exp(-dt / 0.09);
            const nx = mx + (tx - mx) * k, ny = my + (ty - my) * k;
            const inv = dt > 0 ? 1 / dt : 0;
            const kv = 1 - Math.exp(-dt / 0.12);
            mvx += ((nx - mx) * inv - mvx) * kv;
            mvy += ((ny - my) * inv - mvy) * kv;
            mx = nx; my = ny;
        } else {
            const kd = 1 - Math.exp(-dt / 0.2);
            mvx -= mvx * kd; mvy -= mvy * kd;
        }
        pres += ((active ? 1 : 0) - pres) * (1 - Math.exp(-dt / (active ? 0.25 : 0.6)));

        // scroll velocity, smoothed once more
        sv += ((ctx.scroll.velocity || 0) - sv) * (1 - Math.exp(-dt / 0.2));

        // ripples age
        for (let i = 0; i < RIPPLES; i++) {
            if (!ripStr[i]) continue;
            const a = (time - ripStart[i] + 3600) % 3600 / ripLife[i];
            if (a >= 1) { ripStr[i] = 0; rip[i * 4 + 2] = 1; rip[i * 4 + 3] = 0; }
            else { rip[i * 4 + 2] = a; rip[i * 4 + 3] = ripStr[i]; }
        }

        if (introState === 'run' && (time - introStart + 3600) % 3600 >= INTRO_DUR) introState = 'done';
    }

    function addRipple(x, y, strength, det) {
        if (!running || !raf || !Number.isFinite(x) || !Number.isFinite(y)) return;
        // an idle slot first; otherwise replace the ripple closest to the end of its life
        let i = -1, far = -1;
        for (let k = 0; k < RIPPLES; k++) {
            if (!ripStr[k]) { i = k; break; }
            const a = ((time - ripStart[k] + 3600) % 3600) / ripLife[k];
            if (a > far) { far = a; i = k; }
        }
        const s = clamp(Number.isFinite(strength) ? strength : 1, 0.2, 2);
        rip[i * 4] = x - rectL;
        rip[i * 4 + 1] = viewH - (y - rectT);
        rip[i * 4 + 2] = 0;
        ripStart[i] = time;
        ripLife[i] = det ? 1.1 : 1.6;
        ripStr[i] = det ? -s : s;
        rip[i * 4 + 3] = ripStr[i];
    }

    function snapPalette() {
        curD.set(palDark[section]);
        curL.set(palLight[section]);
        mixAlert();
    }
    function mixAlert() {
        const a = alertAmt;
        for (let i = 0; i < 15; i++) {
            outD[i] = curD[i] + (alertDark[i] - curD[i]) * a;
            outL[i] = curL[i] + (alertLight[i] - curL[i]) * a;
        }
    }

    /* ----- draw ----- */

    function draw(motion) {
        if (!gl || lost || !prog) return;
        let scanY = OFF, introY = OFF;
        if (motion) {
            const sweep = 0.42;                                     // fraction of the period spent sweeping
            if (scanPhase < sweep) scanY = -60 + (scanPhase / sweep) * (viewH + 660);
            if (introState === 'wait') introY = -200;
            else if (introState === 'run') {
                const t = clamp(((time - introStart + 3600) % 3600) / INTRO_DUR, 0, 1);
                introY = -60 + easeInOut(t) * (viewH + 260);
            }
        }
        const speed = Math.hypot(mvx, mvy);
        const sn = speed > 1 ? Math.min(1, speed / 1600) / speed : 0;  // velocity → direction × 0..1
        const svAbs = Math.abs(sv);
        const svn = (sv < 0 ? -1 : 1) * (1 - Math.exp(-svAbs / 40));

        gl.uniform4f(U.u_view, canvas.width, canvas.height, effScale, unit);
        gl.uniform4f(U.u_clock, time, flowT, scanY, introY);
        gl.uniform4f(U.u_mode, themeVal, alertAmt, motion, grid);
        gl.uniform4f(U.u_mouse, mx, my, motion ? pres : 0, Math.min(1, speed / 1600));
        gl.uniform4f(U.u_move, mvx * sn, mvy * sn, motion ? svn : 0, ctx.scroll.y || 0);
        gl.uniform4fv(U.u_rip, rip);
        gl.uniform3fv(U.u_pd, outD);
        gl.uniform3fv(U.u_pl, outL);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /* ----- adaptive resolution (frame-time EMA with hysteresis) ----- */

    function adapt(dtMs, now) {
        if (pinnedScale) return;
        ema += (dtMs - ema) * 0.1;
        if (cool > 0) { cool -= dtMs; return; }

        if (verifyFrom >= 0) {
            // A step down that didn't make frames faster means we aren't GPU-bound
            // (refresh-rate cap, battery saver, busy main thread): undo it.
            if (ema > verifyEma * 0.85) {
                lockUntil[verifyFrom] = 0;
                // back off exponentially (1, 2, 4, 8, 16 min): a refresh-rate cap or a busy
                // main thread would otherwise cost a soft, re-gridded background every minute
                noDownUntil = now + 60000 * 2 ** Math.min(failedDowns++, 4);
                setTier(verifyFrom);
                cool = 1500;
            } else failedDowns = 0;                                   // the step down helped
            verifyFrom = -1;
            return;
        }

        const hi = capMs ? capMs * 1.35 : 22;
        if (ema > hi) {
            under = 0; recov = 0;
            over += dtMs;
            if (over > 1200 && tier > 0 && now >= noDownUntil) {
                over = 0;
                lockUntil[tier] = now + lockDur[tier];               // don't climb back too soon
                lockDur[tier] = Math.min(lockDur[tier] * 2, 300000);
                verifyFrom = tier; verifyEma = ema;
                setTier(tier - 1);
                cool = 1200;
            }
            return;
        }
        over = 0;
        const up = tier + 1;
        if (up >= TIERS.length || now < lockUntil[up]) { under = 0; recov = 0; return; }
        // comfortably fast (high-refresh display with headroom): climb, even past the start tier
        if (!capMs && ema < 12) {
            under += dtMs;
            if (under > 4000) { under = 0; setTier(up); cool = 1200; return; }
        } else under = 0;
        // recovered after an earlier step down: climb back toward the start tier
        if (up <= initialTier && ema < (capMs ? capMs * 1.12 : 18)) {
            recov += dtMs;
            if (recov > 6000) { recov = 0; setTier(up); cool = 1200; }
        } else recov = 0;
    }
}

// If site.css didn't position the layer (missing/broken stylesheet), pin it
// behind the content ourselves so the page still looks intentional.
function layerSafetyNet(canvas) {
    try {
        if (getComputedStyle(canvas).position !== 'static') return;
        Object.assign(canvas.style, {
            position: 'fixed', inset: '0', width: '100%', height: '100%',
            zIndex: '-1', pointerEvents: 'none', display: 'block',
        });
    } catch (e) { /* ignore */ }
}
