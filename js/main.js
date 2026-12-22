/* ==========================================================================
   main.js — the orchestrator.

   Owns the shared `ctx` object every effect module receives:
     - an event bus (ctx.emit / ctx.on) so modules talk without importing each other
     - live pointer + scroll state (one set of listeners instead of ten)
     - the fx and theme toggles, and the red-alert flag
     - the boot handshake (ctx.bootDone resolves when the intro may start)
   Then it loads every module in js/fx/ in parallel. Each load is isolated in
   its own try/catch, so one broken effect can never take the page down.

   Debug helpers:  ?skip=shader,network   ?only=text,scroll   ?noboot
   and window.okj is the live ctx.
   ========================================================================== */

const MODULES = ['boot', 'shader', 'network', 'text', 'scroll', 'cards', 'cursor', 'hud', 'terminal'];

const root = document.documentElement;
const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
const fineMQ = window.matchMedia('(hover: hover) and (pointer: fine)');
const conn = navigator.connection || {};

const THEME_COLOR = { dark: '#06080a', light: '#f4f2ec' };

const bus = new EventTarget();
let resolveBoot;
const bootDone = new Promise((resolve) => { resolveBoot = resolve; });

const ctx = {
    root,
    bus,
    bootDone,
    // Rough "go easy on this device" hint: touch-first, very few cores, data saver, or a small screen.
    // (hardwareConcurrency counts logical cores, so an ordinary 4-core laptop reports 8.)
    lowPower: !fineMQ.matches
        || (navigator.hardwareConcurrency || 8) <= 2
        || conn.saveData === true
        || Math.min(window.innerWidth, window.innerHeight) < 600,
    pointer: { x: window.innerWidth / 2, y: window.innerHeight / 2, nx: 0.5, ny: 0.5, inside: false, down: false, type: 'mouse' },
    scroll: { y: window.scrollY, max: 1, progress: 0, velocity: 0 },
    stats: { packets: 0, detections: 0, start: performance.now() },
    modules: {},

    emit(type, detail = {}) {
        bus.dispatchEvent(new CustomEvent(type, { detail }));
    },
    on(type, fn) {
        const handler = (e) => fn(e.detail);
        bus.addEventListener(type, handler);
        return () => bus.removeEventListener(type, handler);
    },

    get fx() { return root.dataset.fx !== 'off'; },
    get reducedMotion() { return reduceMQ.matches; },
    get finePointer() { return fineMQ.matches; },
    get theme() { return root.dataset.theme === 'light' ? 'light' : 'dark'; },
    get alert() { return root.dataset.alert === 'on'; },
    get booting() { return root.hasAttribute('data-boot'); },

    finishBoot,
    setFx,
    setTheme,
    setAlert,
};

window.okj = ctx;

/* ---------- boot handshake ---------- */

let bootFinished = false;

// Called by boot.js the moment its exit animation starts revealing the page
// (boot.js removes html[data-boot] itself once the overlay is fully gone).
function finishBoot() {
    if (bootFinished) return;
    bootFinished = true;
    try { sessionStorage.setItem('okj-booted', '1'); } catch (e) { /* private mode */ }
    ctx.emit('boot:done');
    resolveBoot();
}

if (!root.hasAttribute('data-boot')) {
    // No boot sequence: start the intro once fonts are in (so letters don't
    // reflow mid-animation), but never wait longer than 700ms.
    Promise.race([
        document.fonts ? document.fonts.ready : Promise.resolve(),
        new Promise((r) => setTimeout(r, 700)),
    ]).then(finishBoot);
} else {
    // Failsafe: if boot.js never loads or throws, don't leave the overlay up.
    setTimeout(() => {
        finishBoot();
        root.removeAttribute('data-boot');
    }, 6000);
}

/* ---------- fx toggle ---------- */

const fxBtn = document.getElementById('fx-toggle');

function syncFxButton() {
    if (!fxBtn) return;
    fxBtn.setAttribute('aria-pressed', String(ctx.fx));
    const state = fxBtn.querySelector('.fx-state');
    if (state) state.textContent = ctx.fx ? 'on' : 'off';
}

// Only a real change is announced: modules re-arm effects on `fx`, so a
// repeated "on" must not replay everything below the fold.
function writeFx(v) {
    syncFxButton();
    if (root.dataset.fx === v) return;
    root.dataset.fx = v;
    syncFxButton();
    ctx.emit('fx', { on: v === 'on' });
}

function setFx(on) {
    const v = on ? 'on' : 'off';
    try { localStorage.setItem('fx', v); } catch (e) { /* ignore */ }
    writeFx(v);
}

fxBtn?.addEventListener('click', () => setFx(!ctx.fx));
syncFxButton();

// If the OS reduced-motion setting flips while the page is open and the
// visitor never chose explicitly, follow it.
reduceMQ.addEventListener?.('change', () => {
    let saved = null;
    try { saved = localStorage.getItem('fx'); } catch (e) { /* ignore */ }
    if (saved === null) writeFx(reduceMQ.matches ? 'off' : 'on');
});

/* ---------- theme toggle (circular view-transition reveal) ---------- */

const themeBtn = document.getElementById('theme-toggle');
const themeMeta = document.querySelector('meta[name="theme-color"]');

let themeWanted = null;   // the latest theme asked for, recorded at once so rapid clicks each count
let themeVT = null;       // the reveal that is running, if any

function syncThemeButton() {
    const next = ctx.theme === 'light' ? 'dark' : 'light';
    if (themeBtn) {
        themeBtn.textContent = next;
        // the accessible name contains the visible word, so "click light" works by voice
        themeBtn.setAttribute('aria-label', `Switch to ${next} theme`);
    }
    if (themeMeta) themeMeta.setAttribute('content', THEME_COLOR[ctx.theme]);
}

// Applies the most recent request, so a view-transition callback that runs
// late can never bring back a theme the visitor has already clicked away from.
function applyTheme() {
    const theme = themeWanted || ctx.theme;
    if (theme === ctx.theme) return;
    root.dataset.theme = theme;
    try { localStorage.setItem('theme', theme); } catch (e) { /* ignore */ }
    syncThemeButton();
    ctx.emit('theme', { theme });
}

function setTheme(theme, originEl) {
    theme = theme === 'light' ? 'light' : 'dark';
    if (theme === (themeWanted || ctx.theme)) return;
    themeWanted = theme;

    // One reveal at a time: switching again mid-reveal finishes it and swaps
    // instantly. Starting a second view transition on top of a running one
    // can crash Chromium's renderer.
    if (themeVT || !document.startViewTransition || !ctx.fx || reduceMQ.matches) {
        themeVT?.skipTransition();
        applyTheme();
        return;
    }

    // The reveal itself is a CSS animation (core.css) that grows a circle from
    // the toggle's centre out to the farthest corner of the window.
    const r = (originEl || themeBtn)?.getBoundingClientRect();
    const x = r ? r.left + r.width / 2 : window.innerWidth - 40;
    const y = r ? r.top + r.height / 2 : 40;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    root.style.setProperty('--vt-x', `${x}px`);
    root.style.setProperty('--vt-y', `${y}px`);
    root.style.setProperty('--vt-r', `${Math.ceil(radius)}px`);

    const vt = document.startViewTransition(applyTheme);
    themeVT = vt;
    vt.ready.catch(() => { /* skipped: the theme is applied either way */ });
    vt.finished.catch(() => {}).finally(() => { if (themeVT === vt) themeVT = null; });
}

themeBtn?.addEventListener('click', () => {
    setTheme((themeWanted || ctx.theme) === 'light' ? 'dark' : 'light', themeBtn);
});
syncThemeButton();

/* ---------- red alert ---------- */

function setAlert(on) {
    if (on) root.dataset.alert = 'on';
    else delete root.dataset.alert;
    ctx.emit('alert', { on: !!on });
}

/* ---------- pointer ---------- */

window.addEventListener('pointermove', (e) => {
    const p = ctx.pointer;
    p.x = e.clientX;
    p.y = e.clientY;
    p.nx = e.clientX / window.innerWidth;
    p.ny = e.clientY / window.innerHeight;
    p.inside = true;
    p.type = e.pointerType;
}, { passive: true });

document.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget) ctx.pointer.inside = false;
});
window.addEventListener('blur', () => { ctx.pointer.inside = false; ctx.pointer.down = false; });

window.addEventListener('pointerdown', (e) => {
    ctx.pointer.down = true;
    if (e.button !== 0 || !ctx.fx) return;
    if (e.target instanceof Element && e.target.closest('.term, input, textarea')) return;
    ctx.emit('ripple', { x: e.clientX, y: e.clientY, strength: 1 });
}, { passive: true });
window.addEventListener('pointerup', () => { ctx.pointer.down = false; }, { passive: true });
window.addEventListener('pointercancel', () => { ctx.pointer.down = false; }, { passive: true });

/* ---------- scroll (position, progress, smoothed velocity) ---------- */

let lastY = window.scrollY;
let lastT = 0;          // 0 = no previous frame in the current run
let lastScrollAt = 0;
let scrollRaf = 0;

// One cheap read per scroll event. Scroll events are dispatched before any
// rAF callback of the same frame, so modules read ctx.scroll.y in their frame
// code instead of touching window.scrollY after they have written styles
// (which would force the browser to lay the page out again mid-frame).
function readScroll() {
    const y = window.scrollY;
    ctx.scroll.y = y;
    ctx.scroll.progress = Math.min(1, Math.max(0, y / ctx.scroll.max));
}

// The page height needs layout, so it is only measured when a size changes.
function measureScroll() {
    ctx.scroll.max = Math.max(1, root.scrollHeight - window.innerHeight);
    readScroll();
}

// velocity is in px per 60Hz frame (positive = scrolling down), eased so it
// rises and decays smoothly; the loop only runs while there is motion.
// Only frame-to-frame rAF timestamps are compared: a scroll handler runs after
// its frame's rAF timestamp was taken, so mixing in performance.now() would
// give a negative interval and a huge fake spike on the first frame.
function scrollTick(t) {
    const y = ctx.scroll.y;
    const dt = lastT ? t - lastT : 0;
    const instant = dt > 4 && dt < 100 ? ((y - lastY) / dt) * 16.667 : 0;
    if (lastT) ctx.scroll.velocity += (instant - ctx.scroll.velocity) * 0.25;
    lastY = y;
    lastT = t;
    const scrolledRecently = performance.now() - lastScrollAt < 150;
    if (scrolledRecently || Math.abs(ctx.scroll.velocity) > 0.02) {
        scrollRaf = requestAnimationFrame(scrollTick);
    } else {
        ctx.scroll.velocity = 0;
        scrollRaf = 0;
        lastT = 0;
    }
}

window.addEventListener('scroll', () => {
    readScroll();
    lastScrollAt = performance.now();
    if (!scrollRaf) scrollRaf = requestAnimationFrame(scrollTick);
}, { passive: true });

window.addEventListener('resize', measureScroll, { passive: true });
if ('ResizeObserver' in window) new ResizeObserver(measureScroll).observe(document.body);
measureScroll();

/* ---------- module loader ---------- */

function pickModules() {
    const q = new URLSearchParams(location.search);
    const list = (k) => (q.get(k) || '').split(',').map((s) => s.trim()).filter(Boolean);
    const only = list('only');
    const skip = list('skip');
    return MODULES.filter((m) => (only.length ? only.includes(m) : true) && !skip.includes(m));
}

async function load(name) {
    try {
        const mod = await import(`./fx/${name}.js`);
        const api = typeof mod.default === 'function' ? await mod.default(ctx) : null;
        ctx.modules[name] = api || true;
    } catch (err) {
        ctx.modules[name] = null;
        console.error(`[okj] module "${name}" failed:`, err);
        // Nothing else will ever lift the boot overlay: do it now rather than
        // leaving a blank screen up until the 6s failsafe.
        if (name === 'boot' && root.hasAttribute('data-boot')) {
            root.removeAttribute('data-boot');
            finishBoot();
        }
    }
}

const picked = pickModules();
if (!picked.includes('boot') && root.hasAttribute('data-boot')) {
    root.removeAttribute('data-boot');
    finishBoot();
}

Promise.all(picked.map(load)).then(() => {
    root.dataset.ready = 'true';
    ctx.emit('ready', { modules: Object.keys(ctx.modules) });
});
