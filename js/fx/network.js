/* ==========================================================================
   js/fx/network.js — the storytelling layer of the background.

   A live network of hosts drifts over the shader. Packets hop node → node
   along the links; every few seconds a malicious one is routed to a sensor
   (the hollow hexagons), gets caught, and a detection fires: a ring pulse,
   the sensor flashes red, the attack path is traced back to the host it came
   from, and a YARA-L-style rule name decodes in beside the sensor.

   Why it stays cheap (target < 3 ms/frame on a laptop):
     - every node / packet / ring / label lives in preallocated typed arrays
       (struct-of-arrays), so the steady-state frame allocates nothing;
     - neighbours come from a uniform spatial hash whose cell size equals the
       link distance, so finding links is O(n) instead of O(n²);
     - links and hosts are bucketed by alpha and stroked/filled once per
       bucket (~20 draw calls for all of them);
     - glows are pre-rendered radial sprites (no shadowBlur).

   Bus:   listens fx, theme, alert, ripple  ·  emits detection { x, y, rule }
   Stats: ctx.stats.packets++ per delivered packet, ctx.stats.detections++
   API:   { fireDetection(opts), burst(x, y, strength), frameStats(), running }
   ========================================================================== */

const MAX_N = 96;          // node slots (the live count scales with the viewport, ≤ 80)
const MAX_DEG = 12;        // neighbours remembered per node (the routing graph)
const MAX_P = 112;         // packet pool
const ROUTE = 8;           // longest planned route, in nodes
const MAX_RING = 32;
const MAX_LABEL = 8;
const MAX_WAVE = 6;
const MAX_TRACE = 6;
const MAX_PTR = 24;        // pointer links drawn at most
const LB = 10;             // link alpha buckets
const LB_CAP = 640;        // segments per bucket
const FL_CAP = 96;         // alert flicker segments
const NB = 6;              // host alpha buckets
const PTR = MAX_N;         // pseudo node index: the visitor's pointer
const TAU = Math.PI * 2;
const EDGE = 48;           // nodes wrap vertically this far outside the viewport
const GPAD = 96;           // horizontal slack of the spatial grid
const SEP = 34;            // personal space between hosts (px)
const PTR_R = 180;         // pointer link radius (px)
const WAVE_SPEED = 950;    // ripple front speed (px/s)
const STAT_N = 300;        // frames kept for frameStats()
// Content the canvas sits under: detection callouts never land behind these.
const BUSY = 'h1,h2,h3,h4,p,li,a,button,pre,code,.card,.btn,.chip,.site-header,.hero-copy,.marquee,.footer-bar,[data-reveal]';
// Text with no glass card behind it: on narrow screens detections keep away from it.
const BARE = 'h1,h2,h3,h4,p,li,a,button,pre,code,.btn,.chip,.marquee,.footer-bar';
const GLASS = '.card,.site-header,.hud';
const MAX_RECT = 128;
const NARROW = 760;        // px: below this the content spans the whole width

// Rule names mirror the owner's real detections and projects.
const RULES = [
    'svc_acct_rename_reuse', 'admin_self_target', 'unauth_username_change', 'brute_force_4625',
    'new_account_4720', 'phish_attachment_exec', 'dlp_exfil_volume', 'impossible_travel',
    'susp_oauth_app_add', 'cloud_public_bucket',
];
const PREFIX = 'rule: ';
const LABELS = RULES.map((r) => PREFIX + r);
const LABEL_MAX = Math.max(...LABELS.map((s) => s.length));
const GLYPHS = '<>/\\|=+*#%01$&!?~^';
const LABEL_FONT = '500 10.5px "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const PALETTES = {
    dark: {
        link: [127, 200, 169], linkMax: 0.16, linkWidth: 0.8,
        node: [196, 234, 217], nodeLo: 0.3, nodeHi: 0.74,
        sensor: [127, 200, 169],
        packet: [[222, 255, 241], [176, 160, 255]],   // benign: mint-white, violet
        glow: [[127, 200, 169], [155, 135, 255]],
        burst: [236, 255, 247],
        mal: [255, 92, 122],
        labelText: '#ffc2cd', labelMuted: '#8b9198',
        pointerMax: 0.36,
        glowOp: 'lighter', glowA: 1, trailA: 1,
    },
    light: {
        link: [17, 19, 21], linkMax: 0.12, linkWidth: 0.8,
        node: [17, 19, 21], nodeLo: 0.26, nodeHi: 0.6,
        sensor: [44, 122, 91],
        packet: [[30, 98, 72], [91, 71, 214]],
        glow: [[44, 122, 91], [91, 71, 214]],
        burst: [17, 19, 21],
        mal: [212, 58, 87],
        labelText: '#b02642', labelMuted: '#5d6268',
        pointerMax: 0.24,
        glowOp: 'source-over', glowA: 0.42, trailA: 0.9,
    },
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((2 - 2 * t) ** 3) / 2);
const easeOut = (t) => 1 - (1 - t) ** 3;
const rand = (a, b) => a + Math.random() * (b - a);
const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
const mix = (a, b, t) => [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * t));
function hash(n) { // integer → [0, 1), stable per input (used for glyph/flicker noise)
    n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
    n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function makeSprite(c) {
    const size = 64, r = size / 2;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const s = cv.getContext('2d');
    const grd = s.createRadialGradient(r, r, 0, r, r, r);
    const a = (v) => `rgba(${c[0]},${c[1]},${c[2]},${v})`;
    grd.addColorStop(0, a(1));
    grd.addColorStop(0.16, a(0.6));
    grd.addColorStop(0.42, a(0.17));
    grd.addColorStop(1, a(0));
    s.fillStyle = grd;
    s.fillRect(0, 0, size, size);
    return cv;
}

export default function init(ctx) {
    const canvas = document.getElementById('fx-network');
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    const g = canvas.getContext('2d');
    if (!g) return null;

    const lowPower = !!ctx.lowPower;
    const MIN_FRAME_MS = lowPower ? 1000 / 30 - 2 : 0;   // 30 fps cap on low-power devices
    const SPAWN_RATE = lowPower ? 4.5 : 6.5;              // packets per second
    const DET_LO = lowPower ? 5 : 4, DET_HI = lowPower ? 9 : 8;

    // If the stylist's .fx-layer rules are missing, keep the canvas a fixed,
    // click-through background layer anyway (inline styles only as a fallback).
    if (getComputedStyle(canvas).position !== 'fixed') {
        const s = canvas.style;
        s.position = 'fixed'; s.left = '0'; s.top = '0';
        s.width = '100%'; s.height = '100%';
        s.pointerEvents = 'none'; s.zIndex = 'var(--z-network)';
    }

    /* ---------------- palette ---------------- */

    let pal, colors, sprites;
    function setPalette(theme) {
        pal = PALETTES[theme === 'light' ? 'light' : 'dark'];
        // Alert mode lerps toward red; precompute 17 steps so frames never build color strings.
        const steps = (c, amt) => Array.from({ length: 17 }, (_, k) => rgb(mix(c, pal.mal, (k / 16) * amt)));
        colors = {
            link: steps(pal.link, 0.92),
            node: steps(pal.node, 0.55),
            sensor: steps(pal.sensor, 1),
            mal: rgb(pal.mal),
            packet: pal.packet.map(rgb),
            burst: rgb(pal.burst),
        };
        sprites = {
            glow: pal.glow.map(makeSprite),
            mal: makeSprite(pal.mal),
            burst: makeSprite(theme === 'light' ? pal.sensor : pal.burst),
            sensor: makeSprite(pal.sensor),
        };
    }
    setPalette(ctx.theme);

    /* ---------------- viewport ---------------- */

    let W = 0, H = 0, dpr = 1, L = 165, L2 = L * L, calmAmt = 0.35;
    let gCols = 1, gRows = 1;
    let cellStart = new Int32Array(2), cellFill = new Int32Array(1);
    const cellItems = new Int16Array(MAX_N);

    function measure() {
        // the canvas's own CSS box (.fx-layer: fixed, 100%) — excludes a classic scrollbar
        const de = document.documentElement;
        const w = Math.max(1, (canvas.clientWidth || de.clientWidth || window.innerWidth) | 0);
        const h = Math.max(1, (canvas.clientHeight || de.clientHeight || window.innerHeight) | 0);
        const d = Math.min(window.devicePixelRatio || 1, lowPower ? 1.5 : 2);
        if (w === W && h === H && d === dpr) return false;
        W = w; H = h; dpr = d;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
        L = W < 700 ? 160 : 172;
        L2 = L * L;
        calmAmt = W >= 900 ? 0.35 : 0.18;
        gCols = Math.ceil((W + 2 * GPAD) / L) + 1;
        gRows = Math.ceil((H + 2 * EDGE) / L) + 1;
        const cells = gCols * gRows;
        if (cellStart.length < cells + 1) {
            cellStart = new Int32Array(cells + 1);
            cellFill = new Int32Array(cells);
        }
        return true;
    }

    // Reading column: links/hosts in the middle ~800px are ~35% quieter.
    const calm = (x) => 1 - calmAmt * (1 - smoothstep(300, 520, Math.abs(x - W * 0.5)));
    // Soft vignette at the top/bottom edges (where nodes wrap around).
    const edgeFade = (y) => smoothstep(-EDGE * 0.5, EDGE * 1.25, y) * smoothstep(-EDGE * 0.5, EDGE * 1.25, H - y);

    /* ---------------- nodes (struct of arrays) ---------------- */

    const nx = new Float32Array(MAX_N), ny = new Float32Array(MAX_N);
    const nvx = new Float32Array(MAX_N), nvy = new Float32Array(MAX_N);
    const nz = new Float32Array(MAX_N), nr = new Float32Array(MAX_N);        // depth 0..1, radius
    const nAng = new Float32Array(MAX_N), nPhase = new Float32Array(MAX_N);  // wander heading, breathing phase
    const nHeat = new Float32Array(MAX_N), nRed = new Float32Array(MAX_N);   // packet/ripple glow, "compromised" glow
    const nFlash = new Float32Array(MAX_N), nArm = new Float32Array(MAX_N);  // sensor: caught flash, incoming threat
    const nFade = new Float32Array(MAX_N), nFadeTo = new Float32Array(MAX_N), nDelay = new Float32Array(MAX_N);
    const nVis = new Float32Array(MAX_N);                                    // fade × edge (per frame)
    const nOn = new Uint8Array(MAX_N), nSens = new Uint8Array(MAX_N), nBorn = new Uint8Array(MAX_N);
    const nGen = new Uint16Array(MAX_N);   // bumped when a node wraps or its slot is reused (invalidates packets)
    const ncx = new Int16Array(MAX_N), ncy = new Int16Array(MAX_N);
    const adj = new Int16Array(MAX_N * MAX_DEG), deg = new Uint8Array(MAX_N);
    const nbIdx = new Int16Array(NB * MAX_N), nbCount = new Int16Array(NB);

    // links, bucketed by alpha
    const lbuf = new Float32Array(LB * LB_CAP * 4), lbCount = new Int32Array(LB);
    const fbuf = new Float32Array(FL_CAP * 4);
    let flCount = 0, linkTotal = 0;

    // pointer links
    const ptrIdx = new Int16Array(MAX_PTR), ptrD = new Float32Array(MAX_PTR);
    let ptrCount = 0, ptrOn = false, ptrX = 0, ptrY = 0;

    // BFS scratch (route planning)
    const bfsDist = new Int8Array(MAX_N), bfsPrev = new Int16Array(MAX_N), bfsQ = new Int16Array(MAX_N);

    /* ---------------- packets ---------------- */

    const pOn = new Uint8Array(MAX_P);
    const pA = new Int16Array(MAX_P), pB = new Int16Array(MAX_P);
    const pGA = new Uint16Array(MAX_P), pGB = new Uint16Array(MAX_P);
    const pT = new Float32Array(MAX_P), pDur = new Float32Array(MAX_P), pPlan = new Float32Array(MAX_P);
    const pAge = new Float32Array(MAX_P);
    const pKind = new Uint8Array(MAX_P);   // 0 benign · 1 malicious · 2 ripple burst · 3 ping to the pointer
    const pTint = new Uint8Array(MAX_P);
    const pHops = new Int8Array(MAX_P);
    const pHunt = new Uint8Array(MAX_P);   // routed to a sensor: a detection fires when it lands
    const pRoute = new Int16Array(MAX_P * ROUTE), pRLen = new Uint8Array(MAX_P), pRI = new Uint8Array(MAX_P);

    /* ---------------- rings, labels, traces, waves ---------------- */

    // ring kinds: 0 detection · 1 detection echo · 2 sensor online · 3 source found · 4 ping
    const rOn = new Uint8Array(MAX_RING), rKind = new Uint8Array(MAX_RING);
    const rX = new Float32Array(MAX_RING), rY = new Float32Array(MAX_RING), rT0 = new Float32Array(MAX_RING);
    const rNode = new Int16Array(MAX_RING), rGen = new Uint16Array(MAX_RING);
    const RING = { // dur, r0, r1, alpha, width
        dur: [0.95, 0.8, 0.9, 0.7, 0.5],
        r0: [5, 4, 4, 3, 2],
        r1: [74, 40, 26, 22, 16],
        a: [0.9, 0.5, 0.45, 0.7, 0.55],
        w: [1.5, 1, 1, 1, 1],
    };

    const lOn = new Uint8Array(MAX_LABEL), lNode = new Int16Array(MAX_LABEL), lRule = new Uint8Array(MAX_LABEL);
    const lT0 = new Float32Array(MAX_LABEL), lDur = new Float32Array(MAX_LABEL);
    const lSide = new Int8Array(MAX_LABEL), lVs = new Int8Array(MAX_LABEL), lText = new Uint8Array(MAX_LABEL);

    const tOn = new Uint8Array(MAX_TRACE), tLen = new Uint8Array(MAX_TRACE), tLit = new Uint8Array(MAX_TRACE);
    const tT0 = new Float32Array(MAX_TRACE);
    const tNodes = new Int16Array(MAX_TRACE * ROUTE), tGens = new Uint16Array(MAX_TRACE * ROUTE);

    const wOn = new Uint8Array(MAX_WAVE);
    const wX = new Float32Array(MAX_WAVE), wY = new Float32Array(MAX_WAVE), wT0 = new Float32Array(MAX_WAVE);
    const wS = new Float32Array(MAX_WAVE), wMax = new Float32Array(MAX_WAVE);
    const wPrev = new Float32Array(MAX_WAVE), wCur = new Float32Array(MAX_WAVE);

    /* ---------------- time / state ---------------- */

    let clock = 0;               // simulated seconds (clamped dt, so nothing jumps after a pause)
    let lastT = 0, raf = 0, running = false, started = false, bootReady = false;
    let spawnAcc = 0, spawnAfter = 0;
    let nextDetAt = 0, huntP = -1, lastDetAt = -99, lastSensor = -1, stormAcc = 0, pingAcc = 0;
    let alertTarget = ctx.alert ? 1 : 0, alertMix = alertTarget;
    let streak = 0;
    let ruleBag = [];
    let cw = 6.3;                // monospace advance of the label font
    const stat = new Float32Array(STAT_N);
    let statI = 0, statN = 0;

    function measureFont() {
        g.save();
        g.font = LABEL_FONT;
        cw = g.measureText('0').width || 6.3;
        g.restore();
    }
    measureFont();
    if (document.fonts && document.fonts.load) document.fonts.load(LABEL_FONT).then(measureFont, () => {});

    /* ---------------- seeding / resizing ---------------- */

    function targetCount() {
        let n = clamp(Math.round((W * H) / 26000), 22, 80);
        if (lowPower) n = Math.round(n * 0.6);
        return Math.min(n, MAX_N - 8);
    }

    // Best-candidate sampling: of a few random spots, take the one farthest from
    // everything already placed. Fills gaps evenly (new nodes land where it's empty).
    let candX = 0, candY = 0;
    function placeCandidate(sensor) {
        let best = -1;
        const half = W * 0.5, gutter = W >= 1000;
        for (let k = 0, tries = sensor ? 14 : 4; k < tries; k++) {   // few tries for hosts = natural clusters
            let x, y;
            if (sensor) {
                x = gutter
                    ? half + (Math.random() < 0.5 ? -1 : 1) * rand(Math.min(460, half - 60), half - 36)
                    : rand(30, W - 30);
                y = rand(Math.min(110, H * 0.25), H - Math.min(70, H * 0.15));
            } else {
                x = rand(12, W - 12);
                y = rand(-EDGE * 0.5, H + EDGE * 0.5);
            }
            let md = 1e12;
            for (let j = 0; j < MAX_N; j++) {
                if (!nOn[j] || (sensor && !nSens[j])) continue;
                const dx = nx[j] - x, dy = ny[j] - y;
                const d2 = dx * dx + dy * dy;
                if (d2 < md) md = d2;
            }
            if (md > best) { best = md; candX = x; candY = y; }
        }
    }

    function addNode(sensor, delay) {
        let i = -1;
        for (let k = 0; k < MAX_N; k++) if (!nOn[k]) { i = k; break; }
        if (i < 0) return -1;
        placeCandidate(sensor);
        nx[i] = candX; ny[i] = candY; nvx[i] = 0; nvy[i] = 0;
        nz[i] = sensor ? 1 : 0.2 + 0.8 * Math.random() ** 0.8;
        nr[i] = 1.5 + nz[i];
        nAng[i] = rand(0, TAU); nPhase[i] = rand(0, TAU);
        nHeat[i] = 0; nRed[i] = 0; nFlash[i] = 0; nArm[i] = 0;
        nFade[i] = 0; nFadeTo[i] = 1; nDelay[i] = clock + delay;
        nOn[i] = 1; nSens[i] = sensor ? 1 : 0; nBorn[i] = 0;
        nGen[i]++;
        return i;
    }

    // Bring the live node count in line with the viewport without teleporting
    // anyone: extra nodes fade out (off-screen ones first), new ones fade in
    // where the network is sparse.
    function reconcile(intro) {
        const want = targetCount();
        const wantS = clamp(Math.round(want / 8), 3, 6);
        let alive = 0, sens = 0;
        for (let i = 0; i < MAX_N; i++) if (nOn[i] && nFadeTo[i] > 0) { alive++; if (nSens[i]) sens++; }

        const cx = W * 0.5, cy = H * 0.5, maxd = Math.hypot(cx, cy) || 1;
        const introDelay = (i) => 0.12 + (Math.hypot(nx[i] - cx, ny[i] - cy) / maxd) * 0.9 + rand(0, 0.25);

        while (sens > wantS) {
            for (let i = MAX_N - 1; i >= 0; i--) if (nOn[i] && nSens[i] && nFadeTo[i] > 0) { nSens[i] = 0; break; }
            sens--;
        }
        while (sens < wantS) {
            const i = addNode(true, 0);
            if (i < 0) break;
            if (intro) nDelay[i] = clock + introDelay(i) + 0.35;
            sens++; alive++;
        }
        while (alive < want) {
            const i = addNode(false, 0);
            if (i < 0) break;
            nDelay[i] = clock + (intro ? introDelay(i) : rand(0, 0.6));
            alive++;
        }
        if (alive > want) {
            let drop = alive - want;
            for (let pass = 0; pass < 2 && drop > 0; pass++) {
                const off = (Math.random() * MAX_N) | 0;
                for (let k = 0; k < MAX_N && drop > 0; k++) {
                    const i = (k + off) % MAX_N;
                    if (!nOn[i] || nSens[i] || nFadeTo[i] === 0) continue;
                    const outside = nx[i] < -10 || nx[i] > W + 10 || ny[i] < -10 || ny[i] > H + 10;
                    if (pass === 0 && !outside) continue;
                    nFadeTo[i] = 0;
                    drop--;
                }
            }
        }
    }

    /* ---------------- simulation ---------------- */

    function integrate(dt) {
        const damp = Math.exp(-0.85 * dt);
        const agit = 1 + 0.7 * alertMix;
        const turn = 2.6 * Math.sqrt(dt) * agit;       // random-walk heading (frame-rate independent)
        const sv = ctx.scroll ? ctx.scroll.velocity || 0 : 0;
        const shift = -sv * dt * 60 * 0.11;             // parallax: near nodes lag the page a little
        streak = clamp(sv * 0.55, -18, 18);
        const half = W * 0.5, guard = W >= 1000;
        const fadeIn = dt / 0.7, fadeOut = dt / 0.9;
        const heatK = Math.exp(-2.8 * dt), flashK = Math.exp(-1.5 * dt), redK = Math.exp(-1.1 * dt);

        ptrOn = running && ctx.finePointer && ctx.pointer.inside && ctx.pointer.type !== 'touch';
        ptrX = ctx.pointer.x; ptrY = ctx.pointer.y;
        ptrCount = 0;

        let waves = 0;
        for (let w = 0; w < MAX_WAVE; w++) {
            if (!wOn[w]) continue;
            wPrev[w] = wCur[w];
            wCur[w] = (clock - wT0[w]) * WAVE_SPEED;
            if (wPrev[w] > wMax[w]) { wOn[w] = 0; continue; }
            waves++;
        }

        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i]) continue;

            // fade in (after an intro delay) / out (then free the slot)
            if (clock >= nDelay[i]) {
                if (nFade[i] < nFadeTo[i]) nFade[i] = Math.min(nFadeTo[i], nFade[i] + fadeIn);
                else if (nFade[i] > nFadeTo[i]) nFade[i] = Math.max(nFadeTo[i], nFade[i] - fadeOut);
            }
            if (nFadeTo[i] === 0 && nFade[i] <= 0) { nOn[i] = 0; nSens[i] = 0; nGen[i]++; continue; }
            if (nSens[i] && !nBorn[i] && nFade[i] > 0.55) { nBorn[i] = 1; addRing(i, 2, 0); }

            const z = nz[i];
            nAng[i] += (Math.random() - 0.5) * turn;
            const acc = 7.5 * (nSens[i] ? 0.45 : 0.55 + 0.6 * z) * agit;
            let ax = Math.cos(nAng[i]) * acc;
            let ay = Math.sin(nAng[i]) * acc;

            // soft bounce off the left/right edges
            const x = nx[i], y = ny[i];
            if (x < 24) ax += (24 - x) * 2.2;
            else if (x > W - 24) ax -= (x - (W - 24)) * 2.2;
            // sensors keep out of the reading column on wide screens
            if (guard && nSens[i]) {
                const off = x - half, lim = Math.min(450, half - 70);
                if (off > -lim && off < lim) ax += (off >= 0 ? 1 : -1) * (lim - Math.abs(off)) * 0.3;
            }
            // the visitor is a node: near ones make room, the ring around it leans in
            if (ptrOn) {
                const dx = x - ptrX, dy = y - ptrY, d2 = dx * dx + dy * dy;
                if (d2 < PTR_R * PTR_R) {
                    const d = Math.sqrt(d2) + 0.001;
                    const f = d < 70 ? (1 - d / 70) * 70 : -Math.sin(((d - 70) / (PTR_R - 70)) * Math.PI) * 9;
                    ax += (dx / d) * f; ay += (dy / d) * f;
                    if (ptrCount < MAX_PTR && nVis[i] > 0.05) { ptrIdx[ptrCount] = i; ptrD[ptrCount] = d; ptrCount++; }
                }
            }
            // ripple fronts kick nodes outward as they pass
            if (waves) {
                for (let w = 0; w < MAX_WAVE; w++) {
                    if (!wOn[w]) continue;
                    const dx = x - wX[w], dy = y - wY[w], d2 = dx * dx + dy * dy;
                    if (d2 > wCur[w] * wCur[w] || d2 <= wPrev[w] * wPrev[w]) continue;
                    const d = Math.sqrt(d2) + 0.001, f = 1 - d / wMax[w];
                    if (f <= 0) continue;
                    const k = 85 * wS[w] * f * f;
                    nvx[i] += (dx / d) * k; nvy[i] += (dy / d) * k;
                    nHeat[i] = Math.max(nHeat[i], 0.9 * f);
                }
            }

            let vx = (nvx[i] + ax * dt) * damp, vy = (nvy[i] + ay * dt) * damp;
            const sp2 = vx * vx + vy * vy;
            if (sp2 > 200 * 200) { const k = 200 / Math.sqrt(sp2); vx *= k; vy *= k; }
            nvx[i] = vx; nvy[i] = vy;
            nx[i] = x + vx * dt;
            ny[i] = y + vy * dt + shift * (0.35 + 0.65 * z);

            // wrap vertically (with the edge fade it's seamless)
            if (ny[i] < -EDGE) { ny[i] += H + 2 * EDGE; nGen[i]++; }
            else if (ny[i] > H + EDGE) { ny[i] -= H + 2 * EDGE; nGen[i]++; }

            nHeat[i] *= heatK; nFlash[i] *= flashK; nRed[i] *= redK; nArm[i] = 0;
            nVis[i] = nFade[i] * edgeFade(ny[i]);
        }
    }

    function buildGrid() {
        const cells = gCols * gRows;
        cellStart.fill(0, 0, cells + 1);
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i]) continue;
            const cx = clamp(Math.floor((nx[i] + GPAD) / L), 0, gCols - 1);
            const cy = clamp(Math.floor((ny[i] + EDGE) / L), 0, gRows - 1);
            ncx[i] = cx; ncy[i] = cy;
            cellStart[cy * gCols + cx + 1]++;
        }
        for (let c = 0; c < cells; c++) { cellStart[c + 1] += cellStart[c]; cellFill[c] = cellStart[c]; }
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i]) continue;
            cellItems[cellFill[ncy[i] * gCols + ncx[i]]++] = i;
        }
    }

    // One pass over neighbouring cells: adjacency (for routing), a little
    // personal-space repulsion, and the link segments bucketed by alpha.
    function linkPass(dt, flicker) {
        for (let b = 0; b < LB; b++) lbCount[b] = 0;
        deg.fill(0);
        flCount = 0; linkTotal = 0;
        const flickP = flicker ? 0.07 * alertMix : 0;
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i]) continue;
            const cx = ncx[i], cy = ncy[i];
            const xi = nx[i], yi = ny[i];
            for (let gy = cy - 1; gy <= cy + 1; gy++) {
                if (gy < 0 || gy >= gRows) continue;
                for (let gx = cx - 1; gx <= cx + 1; gx++) {
                    if (gx < 0 || gx >= gCols) continue;
                    const c = gy * gCols + gx;
                    for (let k = cellStart[c], e = cellStart[c + 1]; k < e; k++) {
                        const j = cellItems[k];
                        if (j <= i) continue;
                        const dx = nx[j] - xi, dy = ny[j] - yi;
                        const d2 = dx * dx + dy * dy;
                        if (d2 >= L2) continue;
                        const d = Math.sqrt(d2) + 0.0001;
                        if (d < SEP && dt > 0) {
                            const f = ((SEP - d) / SEP) * 26 * dt;
                            const ux = dx / d, uy = dy / d;
                            nvx[i] -= ux * f; nvy[i] -= uy * f;
                            nvx[j] += ux * f; nvy[j] += uy * f;
                        }
                        const v = nVis[i] < nVis[j] ? nVis[i] : nVis[j];
                        if (v < 0.02) continue;
                        if (nFadeTo[i] > 0 && nFadeTo[j] > 0 && deg[i] < MAX_DEG && deg[j] < MAX_DEG) {
                            adj[i * MAX_DEG + deg[i]++] = j;
                            adj[j * MAX_DEG + deg[j]++] = i;
                        }
                        const q = d / L;
                        const a = (1 - q * q) * v * (0.55 + 0.45 * (nz[i] < nz[j] ? nz[i] : nz[j])) * calm((xi + nx[j]) * 0.5);
                        if (a < 0.025) continue;
                        if (flickP && flCount < FL_CAP && Math.random() < flickP) {
                            const o = flCount++ * 4;
                            fbuf[o] = xi; fbuf[o + 1] = yi; fbuf[o + 2] = nx[j]; fbuf[o + 3] = ny[j];
                        }
                        const b = a >= 1 ? LB - 1 : (a * LB) | 0;
                        if (lbCount[b] >= LB_CAP) continue;
                        const o = (b * LB_CAP + lbCount[b]++) * 4;
                        lbuf[o] = xi; lbuf[o + 1] = yi; lbuf[o + 2] = nx[j]; lbuf[o + 3] = ny[j];
                        linkTotal++;
                    }
                }
            }
        }
    }

    /* ---------------- packets ---------------- */

    function freePacket() {
        for (let p = 0; p < MAX_P; p++) if (!pOn[p]) return p;
        return -1;
    }

    const usable = (j) => nOn[j] && nFadeTo[j] > 0 && nVis[j] > 0.3;

    function hopDur(a, b) {
        const dx = nx[b] - nx[a], dy = ny[b] - ny[a];
        return clamp(Math.sqrt(dx * dx + dy * dy) / 110, 0.8, 1.6) * rand(0.92, 1.1);
    }

    function launch(p, a, b, kind) {
        pOn[p] = 1; pA[p] = a; pB[p] = b;
        pGA[p] = nGen[a]; pGB[p] = b === PTR ? 0 : nGen[b];
        pT[p] = 0; pAge[p] = 0; pKind[p] = kind; pTint[p] = 0;
        pHops[p] = 0; pHunt[p] = 0; pRLen[p] = 0; pRI[p] = 0; pPlan[p] = 0;
        pDur[p] = b === PTR ? 0.55 : hopDur(a, b);
    }

    // Random neighbour of i (never `avoid`), nudged to keep heading (dirx, diry).
    function pickNeighbor(i, avoid, noSensors, dirx, diry) {
        const n = deg[i], base = i * MAX_DEG;
        let best = -1, bestS = -1e9;
        for (let k = 0; k < n; k++) {
            const j = adj[base + k];
            if (j === avoid || !usable(j) || (noSensors && nSens[j])) continue;
            let s = Math.random();
            if (dirx || diry) {
                const dx = nx[j] - nx[i], dy = ny[j] - ny[i];
                s += (0.7 * (dx * dirx + dy * diry)) / (Math.sqrt(dx * dx + dy * dy) + 0.001);
            }
            if (s > bestS) { bestS = s; best = j; }
        }
        return best;
    }

    function spawnRandom() {
        const p = freePacket();
        if (p < 0) return;
        const mal = Math.random() < 0.1 + 0.75 * alertMix;
        for (let tries = 0; tries < 8; tries++) {
            const a = (Math.random() * MAX_N) | 0;
            if (!usable(a) || !deg[a] || nVis[a] < 0.45) continue;
            const b = pickNeighbor(a, -1, mal, 0, 0);
            if (b < 0) continue;
            launch(p, a, b, mal ? 1 : 0);
            pHops[p] = (Math.random() * 3) | 0;   // 1–3 links in total
            pTint[p] = !mal && Math.random() < 0.2 ? 1 : 0;
            return;
        }
    }

    // BFS outward from the sensor over the live link graph; returns a source
    // `hops` links away (or the farthest reachable) with bfsPrev leading home.
    function planFrom(sensor, hops) {
        bfsDist.fill(-1);
        bfsDist[sensor] = 0;
        bfsQ[0] = sensor;
        let qh = 0, qt = 1, far = 0;
        while (qh < qt) {
            const u = bfsQ[qh++], du = bfsDist[u];
            if (du >= hops) continue;
            for (let k = 0, n = deg[u]; k < n; k++) {
                const v = adj[u * MAX_DEG + k];
                if (bfsDist[v] !== -1 || nSens[v] || !usable(v) || nearBare(nx[v], ny[v], 14)) continue;
                bfsDist[v] = du + 1; bfsPrev[v] = u; bfsQ[qt++] = v;
                if (du + 1 > far) far = du + 1;
            }
        }
        if (!far) return -1;
        let src = -1, cnt = 0;
        for (let k = 1; k < qt; k++) {
            const v = bfsQ[k];
            if (bfsDist[v] === far && Math.random() * ++cnt < 1) src = v;
        }
        return src;
    }

    /* ---------- content rects (cached; frames only do arithmetic, no DOM) ----------
       Layout boxes (offset chain, so reveal/tilt/parallax transforms don't skew them)
       of the outermost BUSY blocks and of bare text. Page space, or client space for
       blocks inside a fixed container (the header). Refreshed off-frame on ready,
       resize, body size changes, fonts and section changes. */
    const busyR = new Float32Array(MAX_RECT * 4), bareR = new Float32Array(MAX_RECT * 4);
    const busyFix = new Uint8Array(MAX_RECT), bareFix = new Uint8Array(MAX_RECT);
    let busyN = 0, bareN = 0, rectTimer = 0;

    function layoutBox(el, out, fix, n) {
        const w = el.offsetWidth, h = el.offsetHeight;
        if (!w || !h || n >= MAX_RECT) return n;
        let x = 0, y = 0, e = el, last = el;
        while (e) { x += e.offsetLeft; y += e.offsetTop; last = e; e = e.offsetParent; }
        const fixed = last !== document.body && last !== document.documentElement;
        const o = n * 4;
        out[o] = x; out[o + 1] = y; out[o + 2] = x + w; out[o + 3] = y + h;
        fix[n] = fixed ? 1 : 0;
        return n + 1;
    }

    function refreshRects() {
        rectTimer = 0;
        let n = 0, m = 0;
        try {
            for (const el of document.querySelectorAll(BUSY)) {
                if (el.parentElement && el.parentElement.closest(BUSY)) continue;   // covered by its block
                n = layoutBox(el, busyR, busyFix, n);
            }
            for (const el of document.querySelectorAll(BARE)) {
                if (el.closest(GLASS) || (el.parentElement && el.parentElement.closest(BARE))) continue;
                m = layoutBox(el, bareR, bareFix, m);
            }
        } catch (e) { /* keep the previous cache */ return; }
        busyN = n; bareN = m;
    }
    function queueRects() {
        clearTimeout(rectTimer);
        rectTimer = setTimeout(refreshRects, 150);
    }

    // Does the client-space box overlap a content block? (labels)
    function boxBusy(x0, y0, x1, y1) {
        const sy = (ctx.scroll && ctx.scroll.y) || 0;
        for (let k = 0, o = 0; k < busyN; k++, o += 4) {
            const dy = busyFix[k] ? 0 : sy;
            if (x1 > busyR[o] && x0 < busyR[o + 2] && y1 + dy > busyR[o + 1] && y0 + dy < busyR[o + 3]) return true;
        }
        return false;
    }

    // Is this client point within `pad` px of bare text? (narrow screens only)
    function nearBare(x, y, pad) {
        if (W >= NARROW) return false;
        const sy = (ctx.scroll && ctx.scroll.y) || 0;
        for (let k = 0, o = 0; k < bareN; k++, o += 4) {
            const py = y + (bareFix[k] ? 0 : sy);
            if (x > bareR[o] - pad && x < bareR[o + 2] + pad && py > bareR[o + 1] - pad && py < bareR[o + 3] + pad) return true;
        }
        return false;
    }

    // Phones: erase most of the network behind bare text (links, packets, rings alike).
    function dimBare() {
        const sy = (ctx.scroll && ctx.scroll.y) || 0;
        g.globalCompositeOperation = 'destination-out';
        g.globalAlpha = 0.75;
        g.fillStyle = '#000';
        for (let k = 0, o = 0; k < bareN; k++, o += 4) {
            const dy = bareFix[k] ? 0 : sy;
            const y0 = bareR[o + 1] - dy - 4, y1 = bareR[o + 3] - dy + 4;
            if (y1 > 0 && y0 < H) g.fillRect(bareR[o] - 4, y0, bareR[o + 2] - bareR[o] + 8, y1 - y0);
        }
        g.globalCompositeOperation = 'source-over';
    }

    // Callout placement (outward/inward × above/below) whose text lands on clear
    // background; the result goes to labSide / labVs.
    let labSide = 1, labVs = -1;
    function placeLabel(s, len) {
        const textW = 12 + len * cw, x0 = nx[s], y0 = ny[s];
        const pref = x0 < W * 0.5 ? -1 : 1;
        for (let k = 0; k < 4; k++) {
            const side = k & 1 ? -pref : pref, vs = k < 2 ? -1 : 1;
            const ex = x0 + side * 15, ey = y0 + vs * 15;
            const tx = side > 0 ? ex + 3 : ex - 3 - textW;
            if (tx < 6 || tx + textW > W - 6 || ey - 16 < 6 || ey + 3 > H - 6) continue;
            if (!boxBusy(tx - 2, ey - 16, tx + textW + 2, ey + 3)) {
                labSide = side; labVs = vs;
                return true;
            }
        }
        labSide = pref; labVs = -1;
        return false;
    }

    function pickSensor(exclude) {
        let pick = -1, cnt = 0, free = -1, fcnt = 0;
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i] || !nSens[i] || nFadeTo[i] === 0 || nVis[i] < 0.75 || i === exclude) continue;
            if (nx[i] < 36 || nx[i] > W - 36 || ny[i] < 86 || ny[i] > H - 46) continue;
            if (nearBare(nx[i], ny[i], 44)) continue;        // phones: ring + brackets clear of bare text
            if (Math.random() * ++cnt < 1) pick = i;
            if (placeLabel(i, LABEL_MAX) && Math.random() * ++fcnt < 1) free = i;
        }
        if (free >= 0) return free;      // prefer a sensor whose callout has clear space
        return pick < 0 && exclude >= 0 ? pickSensor(-1) : pick;
    }

    // A malicious packet routed hop by hop to a sensor, timed to land in `travel` s.
    function launchHunted(travel, hops) {
        const s = pickSensor(lastSensor);
        if (s < 0) return -1;
        const src = planFrom(s, hops);
        if (src < 0) return -1;
        const p = freePacket();
        if (p < 0) return -1;
        const base = p * ROUTE;
        let len = 0;
        for (let v = src; v !== s && len < ROUTE - 1; v = bfsPrev[v]) pRoute[base + len++] = v;
        pRoute[base + len++] = s;
        launch(p, pRoute[base], pRoute[base + 1], 1);
        pRLen[p] = len; pRI[p] = 0; pHunt[p] = 1;
        pPlan[p] = clamp(travel / (len - 1), 0.4, 1.6);
        pDur[p] = pPlan[p];
        return p;
    }

    function retire(p) {
        pOn[p] = 0;
        if (p === huntP) huntP = -1;
    }

    function deliver(p) {
        if (ctx.stats) ctx.stats.packets++;
        retire(p);
    }

    function hop(p, a, b) {
        pA[p] = a; pB[p] = b; pGA[p] = nGen[a]; pGB[p] = nGen[b]; pT[p] = 0;
        pDur[p] = pPlan[p] || (pKind[p] === 2 ? rand(0.42, 0.62) : hopDur(a, b));
    }

    function arrive(p) {
        const a = pA[p], b = pB[p];
        if (b === PTR) { addRingAt(ptrX, ptrY, 4); deliver(p); return; }
        const kind = pKind[p];
        nHeat[b] = Math.max(nHeat[b], kind === 2 ? 0.8 : 0.55);

        if (pRLen[p]) {                                   // planned route
            const ri = ++pRI[p];
            if (ri >= pRLen[p] - 1) {
                if (pHunt[p]) detect(b, p, false);
                deliver(p);
                return;
            }
            const nb = pRoute[p * ROUTE + ri + 1];
            const dx = nx[nb] - nx[b], dy = ny[nb] - ny[b];
            if (!nOn[nb] || nFadeTo[nb] === 0 || dx * dx + dy * dy > L2 * 1.7) { retire(p); return; }
            hop(p, b, nb);
            return;
        }
        if (pHops[p] > 0) {                               // random walk, keeps its heading
            const dx = nx[b] - nx[a], dy = ny[b] - ny[a];
            const d = Math.sqrt(dx * dx + dy * dy) + 0.001;
            const nb = pickNeighbor(b, a, kind === 1, dx / d, dy / d);
            if (nb >= 0) { pHops[p]--; hop(p, b, nb); return; }
        }
        deliver(p);
    }

    function updatePackets(dt) {
        const sp = 1 + 0.75 * alertMix;
        for (let p = 0; p < MAX_P; p++) {
            if (!pOn[p]) continue;
            const a = pA[p], b = pB[p];
            if (!nOn[a] || pGA[p] !== nGen[a]) { retire(p); continue; }
            if (b === PTR ? !ptrOn : (!nOn[b] || pGB[p] !== nGen[b])) { retire(p); continue; }
            pAge[p] += dt;
            pT[p] += (dt * (pPlan[p] || pKind[p] >= 2 ? 1 : sp)) / pDur[p];
            // a hunted packet on its last hop "arms" the sensor it's heading for
            if (pHunt[p] && pRI[p] === pRLen[p] - 2 && b !== PTR) nArm[b] = Math.max(nArm[b], pT[p]);
            if (pT[p] >= 1) { pT[p] = 1; arrive(p); }
        }
    }

    /* ---------------- detections ---------------- */

    function nextRule() {
        if (!ruleBag.length) {
            ruleBag = RULES.map((_, i) => i);
            for (let i = ruleBag.length - 1; i > 0; i--) {
                const j = (Math.random() * (i + 1)) | 0;
                const t = ruleBag[i]; ruleBag[i] = ruleBag[j]; ruleBag[j] = t;
            }
        }
        return ruleBag.pop();
    }

    function detect(s, p, force) {
        const storm = alertTarget > 0 && alertMix > 0.3;
        if (!force && !storm && clock - lastDetAt < 2.4) return null;
        lastDetAt = clock;
        lastSensor = s;
        const rule = nextRule();
        nFlash[s] = 1;
        addRing(s, 0, 0);
        addRing(s, 1, 0.13);
        addLabel(s, rule, storm ? 1.25 : 1.6);
        if (p >= 0 && pRLen[p] > 1) addTrace(p);
        if (ctx.stats) ctx.stats.detections++;
        const detail = { x: Math.round(nx[s]), y: Math.round(ny[s]), rule: RULES[rule] };
        ctx.emit('detection', detail);
        return detail;
    }

    function schedule(dt) {
        if (clock < spawnAfter) return;

        // steady background traffic
        spawnAcc += dt * SPAWN_RATE * (1 + 1.4 * alertMix);
        while (spawnAcc >= 1) { spawnAcc -= 1; spawnRandom(); }

        if (alertTarget && alertMix > 0.5) {
            // red alert: a detection storm across the sensors
            stormAcc -= dt;
            if (stormAcc <= 0) {
                stormAcc = rand(0.22, 0.6);
                if (launchHunted(rand(0.35, 0.7), 1 + (Math.random() < 0.5 ? 1 : 0)) < 0) {
                    const s = pickSensor(lastSensor);
                    if (s >= 0) detect(s, -1, true);
                }
            }
        } else if (huntP < 0) {
            // one hunted packet at a time, launched so it lands on schedule
            const lead = nextDetAt - clock;
            if (lead <= 3) {
                huntP = launchHunted(Math.max(1.5, lead), 2 + (Math.random() < 0.55 ? 1 : 0));
                if (huntP < 0) nextDetAt = Math.max(nextDetAt, clock + 0.4);
            }
        }

        // now and then a nearby host pings the visitor
        if (ptrOn && ptrCount) {
            pingAcc += dt;
            if (pingAcc > 2.4) {
                pingAcc = rand(-0.8, 0);
                let best = -1, bd = 1e9;
                for (let k = 0; k < ptrCount; k++) if (ptrD[k] > 40 && ptrD[k] < bd) { bd = ptrD[k]; best = ptrIdx[k]; }
                const p = best >= 0 ? freePacket() : -1;
                if (p >= 0) launch(p, best, PTR, 3);
            }
        }
    }

    function onDetectionLanded() {
        nextDetAt = clock + rand(DET_LO, DET_HI);
    }

    /* ---------------- rings / labels / traces / ripple ---------------- */

    function freeSlot(on, t0) {
        let oldest = 0;
        for (let k = 0; k < on.length; k++) {
            if (!on[k]) return k;
            if (t0[k] < t0[oldest]) oldest = k;
        }
        return oldest;
    }

    function addRing(node, kind, delay) {
        const k = freeSlot(rOn, rT0);
        rOn[k] = 1; rKind[k] = kind; rT0[k] = clock + delay;
        rNode[k] = node; rGen[k] = nGen[node]; rX[k] = nx[node]; rY[k] = ny[node];
    }
    function addRingAt(x, y, kind) {
        const k = freeSlot(rOn, rT0);
        rOn[k] = 1; rKind[k] = kind; rT0[k] = clock; rNode[k] = -1; rX[k] = x; rY[k] = y;
    }

    function addLabel(s, rule, dur) {
        let k = -1;
        for (let l = 0; l < MAX_LABEL; l++) if (lOn[l] && lNode[l] === s) k = l;   // one label per sensor
        if (k < 0) k = freeSlot(lOn, lT0);
        lOn[k] = 1; lNode[k] = s; lRule[k] = rule; lT0[k] = clock; lDur[k] = dur;
        // The canvas sits under the content, so the callout goes where no text or
        // card is; with no clear spot only the lock-on brackets show.
        lText[k] = placeLabel(s, LABELS[rule].length) ? 1 : 0;
        lSide[k] = labSide;
        lVs[k] = labVs;
    }

    function addTrace(p) {
        const k = freeSlot(tOn, tT0);
        const len = Math.min(pRLen[p], ROUTE);
        tOn[k] = 1; tT0[k] = clock; tLen[k] = len; tLit[k] = 0;
        for (let i = 0; i < len; i++) {
            const v = pRoute[p * ROUTE + i];
            tNodes[k * ROUTE + i] = v; tGens[k * ROUTE + i] = nGen[v];
        }
    }

    function updateTransient() {
        for (let k = 0; k < MAX_TRACE; k++) {
            if (!tOn[k]) continue;
            const tau = clock - tT0[k];
            if (tau > 1.5) { tOn[k] = 0; continue; }
            if (!tLit[k] && tau > 0.42) {                       // trace reached the source host
                tLit[k] = 1;
                const src = tNodes[k * ROUTE];
                if (nOn[src] && nGen[src] === tGens[k * ROUTE]) { nRed[src] = 1; addRing(src, 3, 0); }
            }
        }
    }

    function onRipple(d) {
        if (!running || !d) return;
        const x = +d.x || 0, y = +d.y || 0, s = clamp(+d.strength || 1, 0.3, 2);
        const w = freeSlot(wOn, wT0);
        wOn[w] = 1; wX[w] = x; wY[w] = y; wT0[w] = clock; wS[w] = s;
        wMax[w] = 560 * s; wPrev[w] = 0; wCur[w] = 0;

        // burst: packets fire outward from the hosts nearest the click
        const want = clamp(Math.round(6 + 4 * Math.min(1, s)), 6, 10);
        let fired = 0;
        for (let round = 0; round < 3 && fired < want; round++) {
            let best = -1, bd = 1e12;
            for (let i = 0; i < MAX_N; i++) {
                if (!usable(i) || !deg[i] || nHeat[i] > 0.95) continue;
                const dx = nx[i] - x, dy = ny[i] - y, d2 = dx * dx + dy * dy;
                if (d2 < bd) { bd = d2; best = i; }
            }
            if (best < 0 || bd > 320 * 320) break;
            nHeat[best] = 1;                                     // mark as used for this burst
            const n = deg[best];
            for (let k = 0; k < n && fired < want; k++) {
                const j = adj[best * MAX_DEG + k];
                if (!usable(j)) continue;
                const dx = nx[j] - x, dy = ny[j] - y;
                const ox = nx[best] - x, oy = ny[best] - y;
                if (dx * dx + dy * dy < ox * ox + oy * oy) continue;   // outward only
                const p = freePacket();
                if (p < 0) return;
                launch(p, best, j, 2);
                pDur[p] = rand(0.42, 0.62);
                pHops[p] = Math.random() < 0.6 ? 1 : 0;
                fired++;
            }
        }
    }

    /* ---------------- drawing ---------------- */

    function hexPath(x, y, r, rot) {
        g.moveTo(x + r * Math.cos(rot), y + r * Math.sin(rot));
        for (let k = 1; k < 6; k++) {
            const a = rot + (k * TAU) / 6;
            g.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
        }
        g.closePath();
    }

    function drawSprite(img, x, y, r, a) {
        if (a <= 0.004) return;
        g.globalAlpha = a > 1 ? 1 : a;
        g.drawImage(img, x - r, y - r, r * 2, r * 2);
    }

    function drawLinks(ai) {
        g.lineWidth = pal.linkWidth;
        g.strokeStyle = colors.link[ai];
        const boost = 1 + 0.6 * alertMix;
        for (let b = 0; b < LB; b++) {
            const n = lbCount[b];
            if (!n) continue;
            g.globalAlpha = Math.min(1, ((b + 0.5) / LB) * pal.linkMax * boost);
            g.beginPath();
            for (let k = 0, o = b * LB_CAP * 4; k < n; k++, o += 4) {
                g.moveTo(lbuf[o], lbuf[o + 1]);
                g.lineTo(lbuf[o + 2], lbuf[o + 3]);
            }
            g.stroke();
        }
        if (flCount) {
            g.strokeStyle = colors.mal;
            g.globalAlpha = 0.34 * alertMix;
            g.lineWidth = 1;
            g.beginPath();
            for (let k = 0, o = 0; k < flCount; k++, o += 4) {
                g.moveTo(fbuf[o], fbuf[o + 1]);
                g.lineTo(fbuf[o + 2], fbuf[o + 3]);
            }
            g.stroke();
        }
    }

    function drawPointerLinks(ai) {
        if (!ptrCount) return;
        g.strokeStyle = colors.link[ai];
        g.lineWidth = 0.9;
        for (let k = 0; k < ptrCount; k++) {
            const i = ptrIdx[k];
            const f = 1 - ptrD[k] / PTR_R;
            g.globalAlpha = pal.pointerMax * f * Math.sqrt(f) * nVis[i];
            g.beginPath();
            g.moveTo(ptrX, ptrY);
            g.lineTo(nx[i], ny[i]);
            g.stroke();
        }
    }

    function drawTraces() {
        g.strokeStyle = colors.mal;
        g.lineWidth = 1.2;
        for (let k = 0; k < MAX_TRACE; k++) {
            if (!tOn[k]) continue;
            const tau = clock - tT0[k];
            const len = tLen[k], base = k * ROUTE;
            // reveal from the sensor back toward the source, then fade
            const reveal = easeOut(clamp(tau / 0.42, 0, 1)) * (len - 1);
            const a = 0.55 * (1 - smoothstep(0.55, 1.5, tau));
            if (a <= 0.01) continue;
            g.globalAlpha = a;
            g.beginPath();
            let v = tNodes[base + len - 1];
            if (!nOn[v] || nGen[v] !== tGens[base + len - 1]) continue;
            g.moveTo(nx[v], ny[v]);
            for (let s = 0; s < len - 1; s++) {
                const from = tNodes[base + len - 1 - s], to = tNodes[base + len - 2 - s];
                if (!nOn[to] || nGen[to] !== tGens[base + len - 2 - s]) break;
                const f = clamp(reveal - s, 0, 1);
                if (f <= 0) break;
                g.lineTo(nx[from] + (nx[to] - nx[from]) * f, ny[from] + (ny[to] - ny[from]) * f);
                v = to;
            }
            g.stroke();
        }
    }

    function drawNodes(ai, animate) {
        for (let b = 0; b < NB; b++) nbCount[b] = 0;
        const lo = pal.nodeLo, span = pal.nodeHi - pal.nodeLo;
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i] || nSens[i]) continue;
            const a = (lo + span * nz[i]) * nVis[i] * calm(nx[i]);
            if (a < 0.02) continue;
            const b = Math.min(NB - 1, ((a / pal.nodeHi) * NB) | 0);
            nbIdx[b * MAX_N + nbCount[b]++] = i;
        }
        const st = animate ? streak : 0;
        const streaking = st > 0.9 || st < -0.9;
        if (streaking) { g.strokeStyle = colors.node[ai]; g.lineCap = 'round'; g.lineWidth = 3; }
        else g.fillStyle = colors.node[ai];
        for (let b = 0; b < NB; b++) {
            const n = nbCount[b];
            if (!n) continue;
            g.globalAlpha = ((b + 0.5) / NB) * pal.nodeHi;
            g.beginPath();
            for (let k = 0; k < n; k++) {
                const i = nbIdx[b * MAX_N + k];
                if (streaking) {
                    g.moveTo(nx[i], ny[i]);
                    g.lineTo(nx[i], ny[i] + st * (0.35 + 0.65 * nz[i]));
                } else {
                    g.moveTo(nx[i] + nr[i], ny[i]);
                    g.arc(nx[i], ny[i], nr[i], 0, TAU);
                }
            }
            if (streaking) g.stroke(); else g.fill();
        }
        g.lineCap = 'butt';

        if (!animate) return;
        // hot hosts (a packet just landed / a ripple passed) and compromised ones
        g.globalCompositeOperation = pal.glowOp;
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i] || nSens[i]) continue;
            const h = nHeat[i], r = nRed[i];
            if (h > 0.04) drawSprite(sprites.glow[0], nx[i], ny[i], 5 + 9 * h, h * 0.55 * pal.glowA * nVis[i]);
            if (r > 0.03) drawSprite(sprites.mal, nx[i], ny[i], 7 + 12 * r, r * 0.85 * pal.glowA * nVis[i]);
        }
        g.globalCompositeOperation = 'source-over';
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i] || nSens[i]) continue;
            const h = nHeat[i], r = nRed[i];
            if (h < 0.08 && r < 0.05) continue;
            g.globalAlpha = Math.min(1, Math.max(h, r) * nVis[i]);
            g.fillStyle = r > h ? colors.mal : colors.node[ai];
            g.beginPath();
            g.arc(nx[i], ny[i], nr[i] + 0.6 * Math.max(h, r), 0, TAU);
            g.fill();
        }
    }

    function drawSensors(animate) {
        for (let s = 0; s < MAX_N; s++) {
            if (!nOn[s] || !nSens[s] || nVis[s] < 0.01) continue;
            const x = nx[s], y = ny[s];
            const vis = nVis[s] * (0.8 + 0.2 * calm(x));
            const br = animate ? 0.5 + 0.5 * Math.sin(clock * 1.65 + nPhase[s]) : 0.5;
            const fl = animate ? nFlash[s] : 0, arm = animate ? nArm[s] : 0;
            const ci = Math.round(Math.max(fl, alertMix * 0.75) * 16);
            const rot = nPhase[s] + (animate ? clock * 0.12 : 0);
            g.strokeStyle = colors.sensor[ci];

            if (fl > 0.02) {
                g.globalCompositeOperation = pal.glowOp;
                drawSprite(sprites.mal, x, y, 16 + 14 * fl, fl * 0.9 * pal.glowA * vis);
                g.globalCompositeOperation = 'source-over';
            }
            // breathing outer ring (tightens while a threat is inbound)
            g.lineWidth = 1;
            g.globalAlpha = vis * (0.1 + 0.12 * br + 0.35 * arm + 0.3 * fl);
            g.beginPath();
            g.arc(x, y, 8.5 + 2.6 * br - 2.5 * arm + 3 * fl, 0, TAU);
            g.stroke();
            // the hexagon itself
            g.lineWidth = 1.25;
            g.globalAlpha = vis * (0.72 + 0.2 * br);
            g.beginPath();
            hexPath(x, y, 4.4 + 1.2 * fl, rot);
            g.stroke();
            if (fl > 0.02) {
                g.fillStyle = colors.mal;
                g.globalAlpha = vis * fl * 0.75;
                g.fill();
            }
            g.fillStyle = colors.sensor[ci];
            g.globalAlpha = vis * 0.9;
            g.fillRect(x - 0.8, y - 0.8, 1.6, 1.6);
        }
    }

    function packetXY(i, out, k) {
        if (i === PTR) { out[k] = ptrX; out[k + 1] = ptrY; }
        else { out[k] = nx[i]; out[k + 1] = ny[i]; }
    }
    const pts = new Float32Array(4);

    function drawPackets() {
        // pass 1: glows (additive in the dark theme)
        g.globalCompositeOperation = pal.glowOp;
        for (let p = 0; p < MAX_P; p++) {
            if (!pOn[p]) continue;
            packetXY(pA[p], pts, 0); packetXY(pB[p], pts, 2);
            const e = easeInOut(pT[p]);
            const hx = pts[0] + (pts[2] - pts[0]) * e, hy = pts[1] + (pts[3] - pts[1]) * e;
            const pa = packetAlpha(p);
            const kind = pKind[p];
            if (kind === 1) drawSprite(sprites.mal, hx, hy, pHunt[p] ? 15 : 12, pa * 0.75 * pal.glowA);
            else if (kind === 2) drawSprite(sprites.burst, hx, hy, 11, pa * 0.6 * pal.glowA);
            else drawSprite(sprites.glow[pTint[p]], hx, hy, 9, pa * 0.5 * pal.glowA);
        }
        g.globalCompositeOperation = 'source-over';

        // pass 2: fading trail (three tapered segments) + bright core
        g.lineCap = 'round';
        for (let p = 0; p < MAX_P; p++) {
            if (!pOn[p]) continue;
            packetXY(pA[p], pts, 0); packetXY(pB[p], pts, 2);
            const ax = pts[0], ay = pts[1], dx = pts[2] - ax, dy = pts[3] - ay;
            const t = pT[p], kind = pKind[p];
            const tl = kind === 1 ? 0.3 : kind === 2 ? 0.34 : 0.22;
            const e0 = easeInOut(t);
            const e1 = easeInOut(t > tl / 3 ? t - tl / 3 : 0);
            const e2 = easeInOut(t > (2 * tl) / 3 ? t - (2 * tl) / 3 : 0);
            const e3 = easeInOut(t > tl ? t - tl : 0);
            const pa = packetAlpha(p) * pal.trailA;
            const col = kind === 1 ? colors.mal : kind === 2 ? colors.burst : kind === 3 ? colors.packet[0] : colors.packet[pTint[p]];
            g.strokeStyle = col;
            g.lineWidth = kind === 1 ? 1.9 : 1.6;
            g.globalAlpha = 0.6 * pa;
            g.beginPath(); g.moveTo(ax + dx * e0, ay + dy * e0); g.lineTo(ax + dx * e1, ay + dy * e1); g.stroke();
            g.lineWidth = 1.2;
            g.globalAlpha = 0.3 * pa;
            g.beginPath(); g.moveTo(ax + dx * e1, ay + dy * e1); g.lineTo(ax + dx * e2, ay + dy * e2); g.stroke();
            g.lineWidth = 0.8;
            g.globalAlpha = 0.12 * pa;
            g.beginPath(); g.moveTo(ax + dx * e2, ay + dy * e2); g.lineTo(ax + dx * e3, ay + dy * e3); g.stroke();
            g.fillStyle = col;
            g.globalAlpha = pa;
            g.beginPath();
            g.arc(ax + dx * e0, ay + dy * e0, kind === 1 ? 2.1 : 1.7, 0, TAU);
            g.fill();
        }
        g.lineCap = 'butt';
    }

    function packetAlpha(p) {
        const a = pA[p], b = pB[p];
        const va = nVis[a], vb = b === PTR ? 1 : nVis[b];
        const v = va + (vb - va) * pT[p];
        return Math.min(1, pAge[p] / 0.18) * v;
    }

    function drawRings() {
        for (let k = 0; k < MAX_RING; k++) {
            if (!rOn[k]) continue;
            const kind = rKind[k], tau = clock - rT0[k], dur = RING.dur[kind];
            if (tau < 0) continue;
            if (tau >= dur) { rOn[k] = 0; continue; }
            const node = rNode[k];
            if (node >= 0 && nOn[node] && nGen[node] === rGen[k]) { rX[k] = nx[node]; rY[k] = ny[node]; }
            const u = tau / dur, e = easeOut(u);
            const r = RING.r0[kind] + (RING.r1[kind] - RING.r0[kind]) * e;
            g.strokeStyle = kind === 2 || kind === 4 ? colors.sensor[0] : colors.mal;
            g.lineWidth = RING.w[kind] * (1 - 0.55 * u);
            g.globalAlpha = RING.a[kind] * (1 - u) * (1 - u);
            g.beginPath();
            g.arc(rX[k], rY[k], r, 0, TAU);
            g.stroke();
        }
    }

    function brackets(x, y, s, arm) {
        g.moveTo(x - s, y - s + arm); g.lineTo(x - s, y - s); g.lineTo(x - s + arm, y - s);
        g.moveTo(x + s - arm, y - s); g.lineTo(x + s, y - s); g.lineTo(x + s, y - s + arm);
        g.moveTo(x + s, y + s - arm); g.lineTo(x + s, y + s); g.lineTo(x + s - arm, y + s);
        g.moveTo(x - s + arm, y + s); g.lineTo(x - s, y + s); g.lineTo(x - s, y + s - arm);
    }

    function drawLabels() {
        let any = false;
        for (let l = 0; l < MAX_LABEL; l++) if (lOn[l]) { any = true; break; }
        if (!any) return;
        g.font = LABEL_FONT;
        g.textBaseline = 'alphabetic';
        g.textAlign = 'left';
        const tick = (clock * 30) | 0;
        for (let l = 0; l < MAX_LABEL; l++) {
            if (!lOn[l]) continue;
            const s = lNode[l], tau = clock - lT0[l], dur = lDur[l];
            if (tau >= dur || !nOn[s]) { lOn[l] = 0; continue; }
            const text = LABELS[lRule[l]], len = text.length;
            const x0 = nx[s], y0 = ny[s], side = lSide[l], vs = lVs[l];
            const textW = 12 + len * cw;

            const inT = clamp(tau / 0.2, 0, 1), outT = clamp((dur - tau) / 0.36, 0, 1);
            let a = nVis[s] * (outT < 1 ? easeOut(outT) : 1);
            if ((tau > 0.05 && tau < 0.32) || outT < 0.5) a *= hash(tick + l * 31) > 0.3 ? 1 : 0.22;   // flicker
            if (a <= 0.01) continue;
            const grow = easeOut(inT) * (outT < 1 ? outT : 1);

            // lock-on brackets close in on the sensor
            const bs = 7.5 + 9 * (1 - easeOut(clamp(tau / 0.24, 0, 1)));
            g.strokeStyle = colors.mal;
            g.lineWidth = 1;
            g.globalAlpha = a * 0.85;
            g.beginPath();
            brackets(x0, y0, bs, 3);
            g.stroke();
            if (!lText[l]) continue;

            // leader: diagonal out of the brackets, then an underline the text sits on
            const ex = x0 + side * 15, ey = y0 + vs * 15;
            g.globalAlpha = a * 0.6;
            g.beginPath();
            g.moveTo(x0 + side * 8, y0 + vs * 8);
            g.lineTo(ex, ey);
            g.lineTo(ex + side * (textW + 4) * grow, ey);
            g.stroke();

            const tx = side > 0 ? ex + 3 : ex - 3 - textW;
            const ty = ey - 4;
            // ▲ marker
            g.fillStyle = colors.mal;
            g.globalAlpha = a;
            g.beginPath();
            g.moveTo(tx + 4, ty - 7.2); g.lineTo(tx + 8, ty - 0.6); g.lineTo(tx, ty - 0.6);
            g.closePath();
            g.fill();

            // text decodes left → right out of random glyphs
            const x1 = tx + 12;
            const reveal = clamp((tau - 0.1) / 0.5, 0, 1) * len, rc = reveal | 0;
            if (rc >= len) {
                g.fillStyle = pal.labelMuted;
                g.fillText(PREFIX, x1, ty);
                g.fillStyle = pal.labelText;
                g.fillText(RULES[lRule[l]], x1 + PREFIX.length * cw, ty);
            } else {
                const end = Math.min(len, rc + 4);
                for (let c = 0; c < end; c++) {
                    const ch = c < rc ? text[c] : GLYPHS[(hash(tick + c * 7 + l * 131) * GLYPHS.length) | 0];
                    if (ch === ' ') continue;
                    g.fillStyle = c >= rc ? colors.mal : c < PREFIX.length ? pal.labelMuted : pal.labelText;
                    g.fillText(ch, x1 + c * cw, ty);
                }
            }
        }
    }

    function render(animate) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.globalAlpha = 1;
        g.globalCompositeOperation = 'source-over';
        g.clearRect(0, 0, canvas.width, canvas.height);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        const ai = Math.round(alertMix * 16);
        drawLinks(ai);
        if (animate) {
            drawTraces();
            drawPointerLinks(ai);
        }
        drawNodes(ai, animate);
        drawSensors(animate);
        if (animate) {
            drawPackets();
            drawRings();
            drawLabels();
            if (W < NARROW) dimBare();   // not in the static frame: it isn't redrawn on scroll
        }
        g.globalAlpha = 1;
    }

    /* ---------------- loop ---------------- */

    function step(dt) {
        clock += dt;
        alertMix += (alertTarget - alertMix) * (1 - Math.exp(-2.4 * dt));
        if (Math.abs(alertTarget - alertMix) < 0.002) alertMix = alertTarget;
        integrate(dt);
        buildGrid();
        linkPass(dt, true);
        updatePackets(dt);
        schedule(dt);
        updateTransient();
    }

    function frame(now) {
        raf = requestAnimationFrame(frame);
        if (MIN_FRAME_MS && now - lastT < MIN_FRAME_MS) return;
        let dt = (now - lastT) / 1000;
        lastT = now;
        if (dt > 0.1) dt = 0.1;          // never let a hiccup or a background tab explode the sim
        else if (dt < 0) dt = 0;
        const t0 = performance.now();
        step(dt);
        render(true);
        stat[statI] = performance.now() - t0;
        statI = (statI + 1) % STAT_N;
        if (statN < STAT_N) statN++;
    }

    function start() {
        if (running) return;
        running = true;
        lastT = performance.now();
        if (!document.hidden && !raf) raf = requestAnimationFrame(frame);
    }

    function stop() {
        running = false;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
    }

    function clearTransient() {
        pOn.fill(0); rOn.fill(0); lOn.fill(0); tOn.fill(0); wOn.fill(0);
        nHeat.fill(0); nRed.fill(0); nFlash.fill(0); nArm.fill(0);
        huntP = -1; ptrCount = 0; streak = 0;
        nextDetAt = clock + rand(2.5, 4.5);
    }

    // fx off (or reduced motion): one still frame — hosts, sensors, links. No packets.
    function drawStatic() {
        for (let i = 0; i < MAX_N; i++) {
            if (!nOn[i]) continue;
            if (nFadeTo[i] === 0) { nOn[i] = 0; nSens[i] = 0; nGen[i]++; continue; }
            nFade[i] = 1; nDelay[i] = 0; nBorn[i] = 1;
            nVis[i] = edgeFade(ny[i]);
        }
        alertMix = alertTarget;
        ptrCount = 0;
        buildGrid();
        linkPass(0, false);
        render(false);
    }

    function begin() {
        if (!ctx.fx) return;
        if (!started) {
            started = true;
            spawnAfter = clock + 0.9;
            nextDetAt = clock + rand(3.6, 5.2);
        }
        start();
    }

    /* ---------------- wiring ---------------- */

    measure();
    reconcile(true);
    if (!ctx.fx) drawStatic();
    queueRects();
    ctx.on('ready', queueRects);
    ctx.on('section', queueRects);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueRects, () => {});
    if ('ResizeObserver' in window && document.body) new ResizeObserver(queueRects).observe(document.body);

    // devicePixelRatio changes (window moved to another monitor, zoom) don't always fire resize
    (function watchDpr() {
        if (!window.matchMedia) return;
        const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        if (!mq.addEventListener) return;
        mq.addEventListener('change', () => {
            if (measure() && !running) drawStatic();
            watchDpr();
        }, { once: true });
    })();

    Promise.resolve(ctx.bootDone).then(() => { bootReady = true; begin(); });

    ctx.on('fx', (d) => {
        if (d && d.on) {
            if (bootReady) begin();
        } else {
            stop();
            clearTransient();
            drawStatic();
        }
    });

    ctx.on('theme', (d) => {
        setPalette(d && d.theme ? d.theme : ctx.theme);
        if (!running) drawStatic();
    });

    ctx.on('alert', (d) => {
        alertTarget = d && d.on ? 1 : 0;
        if (alertTarget) stormAcc = 0.2;
        if (!running) drawStatic();
    });

    ctx.on('ripple', onRipple);

    // detections land on a schedule: re-arm the timer when the hunted one lands
    ctx.on('detection', () => onDetectionLanded());

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            if (raf) cancelAnimationFrame(raf);
            raf = 0;
        } else if (running && !raf) {
            lastT = performance.now();
            raf = requestAnimationFrame(frame);
        }
    });

    // Canvas size follows the viewport within a frame; the node count catches
    // up after the resize settles (debounced) so nothing teleports.
    let sizeRaf = 0, settleTimer = 0;
    window.addEventListener('resize', () => {
        if (!sizeRaf) {
            sizeRaf = requestAnimationFrame(() => {
                sizeRaf = 0;
                if (measure() && !running) drawStatic();
            });
        }
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
            measure();
            reconcile(false);
            if (!running) drawStatic();
            refreshRects();
        }, 180);
    }, { passive: true });

    /* ---------------- API (debugging / tests) ---------------- */

    return {
        get running() { return running; },
        // Fire a detection now. { packet: true } routes a real malicious packet
        // to a sensor instead (lands in ~1.4 s). { sensor: i } picks the sensor.
        fireDetection(opts = {}) {
            if (!running) return null;
            if (opts.packet) return launchHunted(1.4, 2) >= 0 ? 'launched' : null;
            const s = opts.sensor != null && nSens[opts.sensor] ? opts.sensor : pickSensor(lastSensor);
            return s >= 0 ? detect(s, -1, true) : null;
        },
        burst(x, y, strength = 1) { onRipple({ x, y, strength }); },
        frameStats() {
            const arr = Array.from(stat.subarray(0, statN)).sort((a, b) => a - b);
            const sum = arr.reduce((a, b) => a + b, 0);
            let nodes = 0, sensors = 0, packets = 0;
            for (let i = 0; i < MAX_N; i++) if (nOn[i]) { nodes++; if (nSens[i]) sensors++; }
            for (let p = 0; p < MAX_P; p++) if (pOn[p]) packets++;
            return {
                frames: arr.length,
                avg: arr.length ? +(sum / arr.length).toFixed(3) : 0,
                p95: arr.length ? +arr[Math.floor(arr.length * 0.95)].toFixed(3) : 0,
                max: arr.length ? +arr[arr.length - 1].toFixed(3) : 0,
                nodes, sensors, links: linkTotal, packets, lowPower, dpr, w: W, h: H,
                callouts: lOn.reduce((n, v, i) => n + (v && lText[i] ? 1 : 0), 0),
                bracketsOnly: lOn.reduce((n, v, i) => n + (v && !lText[i] ? 1 : 0), 0),
            };
        },
    };
}
