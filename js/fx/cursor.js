/* ==========================================================================
   js/fx/cursor.js — the targeting reticle + magnetic elements.

   Only runs with a fine pointer (mouse/trackpad) and fx on. Then it:
     - hides the native cursor (html[data-cursor="on"]) and draws a HUD
       reticle: a dot glued to the pointer, a ring that trails it on a spring,
       four corner brackets and a tiny mono label (shown only when locked)
     - "locks" onto interactive elements: the brackets spring out to frame the
       element, the ring collapses into the dot and the label decodes into the
       action (send mail, call, open ↗, jump ↓, toggle theme …)
     - shows a crosshair over cards and a caret over plain text
     - fires a pulse + spark burst on click (main.js already emits `ripple`)
     - pulls [data-magnetic] elements toward the pointer (owns `transform`)

   How it stays cheap:
     - ONE rAF loop that only runs while something is moving: it sleeps once
       the pointer is still and every spring has settled, and wakes on input
     - the reticle parts move with transform: translate3d (compositor only)
     - no layout reads in rAF or in the scroll handler. The locked element's
       rect and the magnet rects are cached together with the scroll offset they
       were read at, and shifted by ctx.scroll.y deltas while the page scrolls
       (elements inside position: fixed/sticky boxes don't shift). Re-reads
       happen in one post-frame task (setTimeout 0 queued from rAF, so layout
       is still clean = cheap): on lock, while an ancestor transitions or the
       lock sits in a tilting card, on resize, and once when scrolling settles
       (120ms without scroll), together with the hit test that
       re-aims the reticle at whatever slid under a still pointer
     - while the boot overlay is up (html[data-boot]) the reticle steps aside
       and the native cursor is back (cursor.css), like for the terminal
     - mode changes are decided on pointerover (when the target changes), not
       on every pointermove

   Hooks:   html[data-cursor="on"]   reticle active, native cursor hidden
            [data-cursor="label"]    makes any element lockable, with that label
            [data-magnetic="12"]     optional max pull in px (default 14, 10 on .contact-email)
   Listens: fx, terminal, ready.     Emits: nothing.
   ========================================================================== */

/* ---------- what counts as what ---------- */

const LOCK_SEL = [
    'a[href]', 'button', 'summary', 'label', 'select',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="switch"]', '[role="menuitem"]',
    ...['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].map((t) => `input[type="${t}"]`),
    '[data-cursor]:not(html)', // :not(html) because <html data-cursor="on"> is our own flag
].join(',');

// text entry keeps the native I-beam; the reticle steps aside
const TEXT_ENTRY_SEL = [
    'textarea', 'input:not([type])', '[contenteditable]:not([contenteditable="false"])',
    ...['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'time', 'datetime-local', 'month', 'week']
        .map((t) => `input[type="${t}"]`),
].join(',');

const CARD_SEL = '.card[data-tilt]';
const TEXT_SEL = 'p, li, dd, dt, blockquote, figcaption, td, th';
// an <li> that wraps layout (e.g. .timeline-item around a card) is structure, not text
const STRUCTURE_SEL = 'div, article, section, aside, ' + CARD_SEL;

// "Plain text" = a block with visible words of its own, outside any link/button
// and outside aria-hidden decoration: not a row of links (p.hero-links,
// p.contact-meta) and not a wrapper around layout. Cached per element.
const proseCache = new WeakMap();
function isProse(el) {
    let v = proseCache.get(el);
    if (v !== undefined) return v;
    v = false;
    if (!el.querySelector(STRUCTURE_SEL)) {
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            if (/\S/.test(n.data) && !n.parentElement.closest(LOCK_SEL + ',[aria-hidden="true"]')) { v = true; break; }
        }
    }
    proseCache.set(el, v);
    return v;
}

/* ---------- tuning ---------- */

const PAD = 6;            // px between an element and its lock frame
const HALF = { idle: 22, card: 31, text: 9, native: 22 }; // half-size of the bracket box per mode
const MAG_FACTOR = 0.3;   // magnets follow 30% of the pointer offset…
const MAG_MAX = 14;       // …up to this many px
const MAG_MAX_BIG = 10;   // cap for the big .contact-email
const GLYPHS = '#%&*+=<>/\\[]{}?!01';

// springs: [stiffness k (1/s²), damping c (1/s)]. ζ = c / (2√k): < 1 overshoots.
const SP = {
    ring: [330, 31],       // the ring trails the dot a little
    ringTight: [900, 60],  // caret / collapsed ring hug the dot
    brIdle: [900, 58],     // brackets ride with the ring
    brLock: [380, 24],     // …and spring out (with overshoot) when locking
    label: [260, 30],      // label trails a touch more: dot → ring → label parallax
    scale: [520, 19],      // press / pop-in
    magIn: [240, 24],      // magnet follow
    magOut: [170, 9],      // magnet release: elastic wobble back home
};
const MAX_H = 1 / 120;    // integration substep (keeps stiff springs stable on slow frames)

/* ---------- tiny spring helpers (semi-implicit Euler, substepped) ---------- */

function spring2(x = 0, y = 0) { return { x, y, vx: 0, vy: 0 }; }

// Advances a 2D spring toward (tx, ty). Returns true once it has settled
// (then it snaps exactly onto the target so the loop can go to sleep).
function step2(s, tx, ty, [k, c], dt, eps = 0.25) {
    const n = Math.ceil(dt / MAX_H);
    const h = dt / n;
    for (let i = 0; i < n; i++) {
        s.vx += (k * (tx - s.x) - c * s.vx) * h;
        s.vy += (k * (ty - s.y) - c * s.vy) * h;
        s.x += s.vx * h;
        s.y += s.vy * h;
    }
    if (Math.abs(tx - s.x) < eps && Math.abs(ty - s.y) < eps
        && Math.abs(s.vx) < eps * 24 && Math.abs(s.vy) < eps * 24) {
        s.x = tx; s.y = ty; s.vx = 0; s.vy = 0;
        return true;
    }
    return false;
}

function step1(s, t, [k, c], dt, eps = 0.002) {
    const n = Math.ceil(dt / MAX_H);
    const h = dt / n;
    for (let i = 0; i < n; i++) {
        s.v += (k * (t - s.x) - c * s.v) * h;
        s.x += s.v * h;
    }
    if (Math.abs(t - s.x) < eps && Math.abs(s.v) < eps * 20) { s.x = t; s.v = 0; return true; }
    return false;
}

const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/* ---------- labels: what will clicking this do? ---------- */

function jumpLabel(hash) {
    let dir = '';
    try {
        const id = decodeURIComponent(hash.slice(1));
        const target = id ? document.getElementById(id) : null;
        if (target) {
            const top = target.getBoundingClientRect().top; // one read, on lock only
            dir = top < -4 ? ' ↑' : top > 4 ? ' ↓' : '';
        } else if (!id || id === 'top') {
            dir = ' ↑';
        }
    } catch (e) { /* malformed hash: plain "jump" */ }
    return 'jump' + dir;
}

function buttonVerb(el) {
    if (el.hasAttribute('data-open-terminal')) return 'open shell';
    const text = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
    if (/\btheme\b|\bdark mode\b|\blight mode\b/.test(text)) return 'toggle theme';
    if (/\bfx\b|\bmotion\b|\beffects\b|\banimations?\b/.test(text)) return 'toggle fx';
    if (/\bshell\b|\bterminal\b|\bconsole\b/.test(text)) return 'open shell';
    if (/\b(close|dismiss|exit)\b/.test(text)) return 'close';
    if (/\bcopy\b/.test(text)) return 'copy';
    if (el.hasAttribute('aria-expanded')) return el.getAttribute('aria-expanded') === 'true' ? 'collapse' : 'expand';
    if (el.hasAttribute('aria-pressed') || el.getAttribute('role') === 'switch') return 'toggle';
    return text.split(' ').find((w) => /^[a-z][a-z-]{1,11}$/.test(w)) || 'press';
}

function actionFor(el) {
    const custom = el.getAttribute('data-cursor');
    if (custom) return custom.trim().slice(0, 24);
    switch (el.tagName) {
        case 'A': {
            const href = el.getAttribute('href') || '';
            if (el.hasAttribute('download')) return 'download';
            if (/^mailto:/i.test(href)) return 'send mail';
            if (/^tel:/i.test(href)) return 'call';
            if (href.startsWith('#')) return jumpLabel(href);
            try {
                const u = new URL(el.href, location.href);
                if (u.origin !== location.origin) return 'open ↗';
                if (u.pathname === location.pathname && u.search === location.search && u.hash) return jumpLabel(u.hash);
            } catch (e) { /* weird href: generic */ }
            return el.target === '_blank' ? 'open ↗' : 'open';
        }
        case 'SUMMARY': return el.parentElement && el.parentElement.open ? 'collapse' : 'expand';
        case 'LABEL': return 'select';
        case 'SELECT': return 'choose';
        case 'INPUT': {
            const t = el.type;
            if (t === 'checkbox' || t === 'radio') return 'toggle';
            if (t === 'range') return 'drag';
            if (t === 'file') return 'browse';
            if (t === 'color') return 'pick';
            return buttonVerb(el);
        }
        default: return buttonVerb(el);
    }
}

/* ========================================================================== */

export default function init(ctx) {
    const root = document.documentElement;
    const fineMQ = window.matchMedia('(hover: hover) and (pointer: fine)');
    const forcedMQ = window.matchMedia('(forced-colors: active)');

    let booted = false;     // ctx.bootDone resolved (the boot overlay sits above us)
    let enabled = false;    // reticle DOM + listeners live
    let termOpen = false;   // terminal open: reticle hidden, native cursor back

    // DOM (only while enabled)
    let cur = null, dot = null, ring = null, label = null, labelNode = null, pulseEl = null;
    let brs = [], sparks = [];
    let ac = null, io = null, ro = null;

    // loop
    let raf = 0, lastT = 0;

    // pointer
    let px = ctx.pointer.x, py = ctx.pointer.y;
    let lastMove = 0, pressed = false, hidden = true, curTarget = null;
    let vw = root.clientWidth, vh = root.clientHeight;

    // mode: idle | card | text | lock | native
    let mode = 'idle', lockEl = null, pendingTimer = 0, unlockAt = -1e9;
    let lockRect = null, lockSY = 0, lockFixed = false, lockTilt = false, lockTrack = 0;
    let booting = root.hasAttribute('data-boot');
    // post-frame work (reads with clean layout): see post()
    let postQueued = false, hitPending = false, hitImmediate = false;

    // springs
    const ringS = spring2(px, py);
    const labelS = spring2(px, py);
    const brS = [spring2(), spring2(), spring2(), spring2()]; // tl, tr, bl, br
    const scaleS = { x: 1, v: 0 };

    // label
    let labelFinal = '', decode = null, labelW = 64, labelH = 18, idleW = 64, idleH = 18;

    // magnets
    let magnets = [], magDirty = true;

    // click fx
    let pulseAnim = null, sparkAnims = [];

    // last written transforms (skip redundant style writes)
    const written = new WeakMap();
    function setTransform(el, value) {
        if (written.get(el) === value) return;
        written.set(el, value);
        el.style.transform = value;
    }

    /* ---------- lifecycle ---------- */

    function want() {
        return booted && ctx.fx && fineMQ.matches && !forcedMQ.matches;
    }

    function sync() {
        const w = want();
        if (w && !enabled) enable();
        else if (!w && enabled) disable();
    }

    function build() {
        cur = document.createElement('div');
        cur.className = 'cur is-hidden';
        cur.setAttribute('aria-hidden', 'true');
        cur.innerHTML =
            '<div class="cur-ring"></div>'
            + '<span class="cur-br" data-c="tl"></span><span class="cur-br" data-c="tr"></span>'
            + '<span class="cur-br" data-c="bl"></span><span class="cur-br" data-c="br"></span>'
            + '<div class="cur-label"></div>'
            + '<span class="cur-pulse"></span>'
            + '<span class="cur-spark"></span>'.repeat(8);
        ring = cur.querySelector('.cur-ring');
        brs = [...cur.querySelectorAll('.cur-br')];
        label = cur.querySelector('.cur-label');
        labelNode = document.createTextNode('');
        label.append(labelNode);
        pulseEl = cur.querySelector('.cur-pulse');
        sparks = [...cur.querySelectorAll('.cur-spark')];

        // The dot lives outside .cur: .cur is a stacking context (fixed + z-index),
        // and mix-blend-mode only blends with what is inside the same stacking
        // context. As a sibling at the root level it can invert the real page.
        dot = document.createElement('div');
        dot.className = 'cur-dot is-hidden';
        dot.setAttribute('aria-hidden', 'true');

        setModeAttr('idle');
        document.body.append(cur, dot);
    }

    function enable() {
        enabled = true;
        build();
        vw = root.clientWidth;
        vh = root.clientHeight;
        measureIdleLabel();

        ac = new AbortController();
        const o = { passive: true, signal: ac.signal };
        window.addEventListener('pointermove', onMove, o);
        document.addEventListener('pointerover', onOver, o);
        document.addEventListener('mouseout', onOut, o);
        window.addEventListener('blur', hide, o);
        window.addEventListener('pointerdown', onDown, o);
        window.addEventListener('pointerup', onUp, o);
        window.addEventListener('pointercancel', onUp, o);
        window.addEventListener('scroll', onScroll, o);
        window.addEventListener('resize', onResize, o);
        document.addEventListener('visibilitychange', onVisibility, o);
        document.addEventListener('transitionstart', onLayoutAnim, o);
        document.addEventListener('animationstart', onLayoutAnim, o);
        document.addEventListener('transitionend', onLayoutAnimEnd, o);
        document.addEventListener('animationend', onLayoutAnimEnd, o);

        // the locked element can change size without any event we hear (text
        // swapping glyphs, a font loading): a ResizeObserver wakes the loop
        ro = 'ResizeObserver' in window ? new ResizeObserver(() => track(12)) : null;
        io = 'IntersectionObserver' in window ? new IntersectionObserver(onMagnetsVisible, { rootMargin: '25% 0px' }) : null;
        collectMagnets();

        // Already over the page (fx just switched back on, or the mouse moved
        // during boot)? applyPause shows up right where the pointer is.
        applyPause();
    }

    function disable() {
        enabled = false;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        lastT = 0;
        clearTimeout(pendingTimer);
        clearTimeout(scrollEndTimer);
        hitPending = false;
        lockTrack = 0;
        ac?.abort();
        ro?.disconnect();
        io?.disconnect();
        ac = ro = io = null;
        resetMagnets(true);
        cur?.remove();
        dot?.remove();
        cur = dot = ring = label = labelNode = pulseEl = null;
        brs = [];
        sparks = [];
        sparkAnims = [];
        pulseAnim = null;
        mode = 'idle';
        lockEl = null;
        lockRect = null;
        curTarget = null;
        decode = null;
        hidden = true;
        pressed = false;
        delete root.dataset.cursor;
    }

    // terminal or boot overlay up (or gone) while enabled
    function applyPause() {
        if (!enabled) return;
        if (termOpen || booting) {
            // native cursor back: for the terminal by dropping the flag, for the
            // boot overlay by cursor.css (html[data-boot] beats data-cursor)
            if (termOpen) delete root.dataset.cursor;
            else root.dataset.cursor = 'on';
            hide();
            resetMagnets(false);
        } else {
            root.dataset.cursor = 'on';
            if (ctx.pointer.inside && ctx.pointer.type !== 'touch') {
                px = ctx.pointer.x;
                py = ctx.pointer.y;
                show();
                // aim at what is under the pointer from the post-frame task
                // (clean layout = a cheap hit test), not right here
                hitPending = true;
                hitImmediate = true;
                queuePost();
            }
        }
    }

    /* ---------- visibility ---------- */

    function show() {
        if (!enabled || termOpen || booting || !hidden) return;
        hidden = false;
        // appear in place (no swoosh in from wherever we were last)
        ringS.x = px; ringS.y = py; ringS.vx = ringS.vy = 0;
        labelS.x = px + 22; labelS.y = py + 18; labelS.vx = labelS.vy = 0;
        const h = HALF[mode] || HALF.idle;
        placeBox(brS, px - h, py - h, px + h, py + h);
        brS.forEach((s) => { s.vx = s.vy = 0; });
        scaleS.x = 0.35; scaleS.v = 0; // tiny pop-in
        cur.classList.remove('is-hidden');
        dot.classList.remove('is-hidden');
        kick();
    }

    function hide() {
        if (!enabled || hidden) return;
        hidden = true;
        pressed = false;
        cur.classList.add('is-hidden');
        dot.classList.add('is-hidden');
        kick(); // let magnets spring home
    }

    /* ---------- input ---------- */

    function onMove(e) {
        if (e.pointerType === 'touch') return;
        px = e.clientX;
        py = e.clientY;
        lastMove = performance.now();
        if (termOpen || booting) return;
        if (e.target !== curTarget) retarget(e.target);
        if (mode === 'lock' && lockTilt) track(4); // the card tilts under it: follow
        if (hidden) show();
        else kick();
    }

    function onOver(e) {
        if (e.pointerType === 'touch' || termOpen || booting) return;
        if (e.target !== curTarget) retarget(e.target);
    }

    function onOut(e) {
        if (!e.relatedTarget) hide(); // left the window
    }

    function onDown(e) {
        if (e.pointerType === 'touch') { hide(); return; }
        if (termOpen || booting) return;
        px = e.clientX;
        py = e.clientY;
        if (hidden) { retarget(e.target, true); show(); }
        if (e.button !== 0 || mode === 'native') return;
        pressed = true;
        scaleS.v -= 3; // a little thump on top of the spring toward the pressed size
        clickFx();
        kick();
    }

    function onUp() {
        if (!pressed) return;
        pressed = false;
        kick();
    }

    let scrollEndTimer = 0;
    // No reads here: cached rects follow ctx.scroll.y in the frame. A debounce,
    // not `scrollend`: that fires after every wheel notch.
    function onScroll() {
        clearTimeout(scrollEndTimer);
        scrollEndTimer = setTimeout(onScrollEnd, 120);
        if (!hidden) kick();
    }

    // Scrolling settled: one re-measure (parallax/reveals may have moved things)
    // and one hit test for what slid under a still pointer. Chromium also
    // re-dispatches pointerover after a scroll; this covers browsers that don't.
    function onScrollEnd() {
        if (!enabled) return;
        magDirty = true;
        if (mode === 'lock') lockTrack = Math.max(lockTrack, 2);
        if (!hidden && !termOpen && !booting) {
            hitPending = true;
            hitImmediate = false;
        }
        if (hidden) queuePost(); else kick();
    }

    function onResize() {
        vw = root.clientWidth;
        vh = root.clientHeight;
        magDirty = true;
        track(4);
    }

    function onVisibility() {
        if (document.hidden) {
            hide();
            if (raf) cancelAnimationFrame(raf);
            raf = 0;
            lastT = 0;
        }
    }

    function onLayoutAnim(e) {
        // something started moving: if it carries the locked element, follow it
        // (post-frame reads keep going for as long as the rect keeps changing)
        if (mode === 'lock' && lockEl && e.target instanceof Node && e.target.contains(lockEl)) track(30);
    }

    function onLayoutAnimEnd(e) {
        const t = e.target;
        if (!(t instanceof Node)) return;
        if (mode === 'lock' && lockEl && t.contains(lockEl)) track(3);
        // a reveal/hover transition on (an ancestor of) a magnet may have moved it
        for (const m of magnets) {
            if (t.contains(m.el)) {
                magDirty = true;
                if (!hidden) kick();
                break;
            }
        }
    }

    // inside a position: fixed/sticky box, scrolling doesn't move it
    // (style reads only, once per lock / magnet)
    function isFixed(el) {
        for (let n = el; n && n !== document.body && n !== root; n = n.parentElement) {
            const p = getComputedStyle(n).position;
            if (p === 'fixed' || p === 'sticky') return true;
        }
        return false;
    }

    function setLockRect(r) {
        lockRect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        lockSY = window.scrollY; // layout was just flushed by the rect read: free
    }

    // the cached lock rect, shifted by how far the page scrolled since it was read
    function lockNow() {
        if (!lockRect) return null;
        const dy = lockFixed ? 0 : ctx.scroll.y - lockSY;
        if (!dy) return lockRect;
        return {
            left: lockRect.left, right: lockRect.right, width: lockRect.width, height: lockRect.height,
            top: lockRect.top - dy, bottom: lockRect.bottom - dy,
        };
    }

    // keep re-reading the lock rect post-frame for at least n frames
    function track(n) {
        if (mode !== 'lock') return;
        lockTrack = Math.max(lockTrack, n);
        kick();
    }

    function queuePost() {
        if (postQueued || !enabled) return;
        postQueued = true;
        setTimeout(post, 0);
    }

    // Runs as its own task right after the frame was rendered, so layout is
    // clean and these reads don't force one. At most one batch per frame.
    function post() {
        postQueued = false;
        if (!enabled) return;
        if (hitPending) {
            hitPending = false;
            if (!hidden && !termOpen && !booting) {
                const t = document.elementFromPoint(px, py);
                if (t !== curTarget || hitImmediate) retarget(t, hitImmediate);
            }
        }
        if (mode === 'lock' && lockEl && lockTrack > 0) {
            if (!lockEl.isConnected) {
                applyMode('idle', null);
            } else {
                const o = lockRect;
                const r = lockEl.getBoundingClientRect();
                const prevTop = o ? o.top + (lockFixed ? 0 : lockSY) : NaN;
                setLockRect(r);
                const moved = !o || Math.abs(o.left - r.left) > 0.5 || Math.abs(o.width - r.width) > 0.5
                    || Math.abs(o.height - r.height) > 0.5 || Math.abs(prevTop - (r.top + (lockFixed ? 0 : lockSY))) > 0.5;
                lockTrack = moved ? Math.max(lockTrack, 12) : lockTrack - 1;
                if (moved) kick();
            }
        }
        if (magDirty && magnets.length) measureMagnets();
    }

    /* ---------- modes ---------- */

    function classify(t) {
        if (!(t instanceof Element)) return ['idle', null];
        if (t.closest(TEXT_ENTRY_SEL)) return ['native', null];
        const lock = t.closest(LOCK_SEL);
        if (lock && !lock.matches(':disabled, [aria-disabled="true"]')) return ['lock', lock];
        if (t.closest(CARD_SEL)) return ['card', null];
        const text = t.closest(TEXT_SEL);
        if (text && isProse(text)) return ['text', null];
        return ['idle', null];
    }

    // Decide the mode for a new target. Entering a lock is instant; leaving a
    // lock or text waits a beat so crossing a 2px gap between two links (or two
    // paragraphs) doesn't flicker the label.
    function retarget(t, immediate = false) {
        curTarget = t;
        if (!enabled) return;
        const [next, el] = classify(t);
        if (next === mode && el === lockEl) {
            clearTimeout(pendingTimer);
            pendingTimer = 0;
            return;
        }
        clearTimeout(pendingTimer);
        pendingTimer = 0;
        const delay = immediate || next === 'lock' ? 0 : mode === 'lock' ? 90 : mode === 'text' ? 130 : 0;
        if (delay) {
            pendingTimer = setTimeout(() => { pendingTimer = 0; applyMode(next, el); }, delay);
        } else {
            applyMode(next, el);
        }
    }

    function setModeAttr(m) {
        cur.dataset.mode = m;
        dot.dataset.mode = m;
    }

    function applyMode(next, el) {
        if (!enabled) return;
        if (lockEl && lockEl !== el) {
            ro?.unobserve(lockEl);
            unlockAt = performance.now();
        }

        if (next === 'lock') {
            // one-time reads for this lock: size, corner radius
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) { next = 'idle'; el = null; }
            // a link wrapping a whole card gets scanned, not framed
            else if (r.width > vw * 0.6 && r.height > vh * 0.45) { next = 'card'; el = null; }
            else {
                const fw = r.width + PAD * 2;
                const fh = r.height + PAD * 2;
                const arm = Math.round(Math.max(8, Math.min(16, Math.min(fw, fh) * 0.32)));
                const cs = getComputedStyle(el);
                const raw = cs.borderTopLeftRadius;
                let er = parseFloat(raw) || 0;
                if (raw.endsWith('%')) er = (er / 100) * Math.min(r.width, r.height);
                er = Math.min(er, Math.min(r.width, r.height) / 2);
                const cr = Math.max(2, Math.min(er + PAD, arm - 2, 14));
                cur.style.setProperty('--cur-lock-arm', arm + 'px');
                cur.style.setProperty('--cur-lock-r', cr + 'px');
                setLockRect(r);
                lockFixed = isFixed(el);
                lockTilt = !!el.closest(CARD_SEL);
                lockTrack = 6; // catch hover transitions that start with the lock
                ro?.observe(el);
            }
        }

        const prev = mode;
        mode = next;
        lockEl = next === 'lock' ? el : null;
        if (next !== 'lock') { lockRect = null; lockTrack = 0; }
        setModeAttr(next);

        if (next === 'lock') {
            setLabel(actionFor(el));
            // acquisition flicker
            if (!hidden && prev !== 'lock') {
                brs.forEach((b) => b.animate(
                    [{ opacity: 0.2 }, { opacity: 1, offset: 0.3 }, { opacity: 0.35, offset: 0.5 }, { opacity: 1 }],
                    { duration: 280, easing: 'linear' },
                ));
            }
        } else {
            if (decode) labelNode.data = labelFinal; // fade out on the finished word, not mid-scramble
            decode = null;
            labelFinal = '';
            labelW = idleW;
            labelH = idleH;
        }
        kick();
    }

    /* ---------- label ---------- */

    function measureIdleLabel() {
        if (!label) return;
        const saved = cur.dataset.mode;
        cur.dataset.mode = 'idle';
        // The label only shows when locked (the HUD owns the pointer coordinates).
        // Outside a lock it trails the pointer invisibly, sized like a typical
        // action, so a new lock can glide it out to the frame.
        const savedText = labelNode.data;
        labelNode.data = 'jump ↓';
        idleW = label.offsetWidth || 64;
        idleH = label.offsetHeight || 18;
        labelNode.data = savedText;
        cur.dataset.mode = saved;
        if (mode !== 'lock') { labelW = idleW; labelH = idleH; }
    }

    function setLabel(text) {
        labelFinal = text;
        labelNode.data = text;
        labelW = label.offsetWidth; // one layout read per lock, not per frame
        labelH = label.offsetHeight;
        decode = { start: performance.now(), dur: Math.max(150, Math.min(320, text.length * 26)) };
    }

    function tickLabel(now) {
        if (mode === 'lock') {
            if (!decode) return false;
            const p = (now - decode.start) / decode.dur;
            if (p >= 1) {
                labelNode.data = labelFinal;
                decode = null;
                return false;
            }
            // decrypt left to right; letters not yet revealed show random glyphs
            const shown = Math.floor(p * labelFinal.length);
            let s = labelFinal.slice(0, shown);
            for (let i = shown; i < labelFinal.length; i++) {
                const ch = labelFinal[i];
                s += /[a-z0-9]/i.test(ch) ? GLYPHS[(Math.random() * GLYPHS.length) | 0] : ch;
            }
            labelNode.data = s;
            return true;
        }
        return false;
    }

    /* ---------- magnets ---------- */

    function collectMagnets() {
        const els = new Set(document.querySelectorAll('[data-magnetic]'));
        // drop magnets that left the DOM
        magnets = magnets.filter((m) => {
            if (els.has(m.el) && m.el.isConnected) return true;
            unpatchMagnet(m);
            io?.unobserve(m.el);
            return false;
        });
        const known = new Set(magnets.map((m) => m.el));
        els.forEach((el) => {
            if (known.has(el)) return;
            const custom = parseFloat(el.getAttribute('data-magnetic'));
            const m = {
                el,
                s: spring2(),
                cx: 0, cy: 0, w: 0, h: 0,
                cap: custom > 0 ? custom : el.classList.contains('contact-email') ? MAG_MAX_BIG : MAG_MAX,
                fixed: isFixed(el), sy: 0,
                vis: !io, // without IntersectionObserver, treat all as visible
                patch: null,
            };
            patchTransition(m);
            magnets.push(m);
            io?.observe(el);
        });
        magDirty = true;
    }

    function onMagnetsVisible(entries) {
        for (const e of entries) {
            const m = magnets.find((x) => x.el === e.target);
            if (m) m.vis = e.isIntersecting;
        }
        magDirty = true;
        if (!hidden) kick();
    }

    // If the stylist's CSS transitions `transform` (or `all`) on a magnet, every
    // per-frame write would be smeared over that duration. Append a 0s transform
    // entry: in transition lists, the LAST entry naming a property wins.
    function patchTransition(m) {
        const cs = getComputedStyle(m.el);
        const props = cs.transitionProperty.split(',').map((s) => s.trim());
        const durs = cs.transitionDuration.split(',').map((s) => parseFloat(s) || 0);
        const hit = props.some((p, i) => (p === 'all' || p === 'transform') && durs[i % durs.length] > 0);
        if (!hit) return;
        const list = (v) => {
            const l = v.split(/,(?![^(]*\))/).map((s) => s.trim());
            return props.map((_, i) => l[i % l.length]);
        };
        const st = m.el.style;
        m.patch = {
            p: st.transitionProperty, d: st.transitionDuration, de: st.transitionDelay, t: st.transitionTimingFunction,
        };
        st.transitionProperty = [...props, 'transform'].join(', ');
        st.transitionDuration = [...list(cs.transitionDuration), '0s'].join(', ');
        st.transitionDelay = [...list(cs.transitionDelay), '0s'].join(', ');
        st.transitionTimingFunction = [...list(cs.transitionTimingFunction), 'linear'].join(', ');
    }

    function unpatchMagnet(m) {
        m.el.style.removeProperty('transform');
        written.delete(m.el);
        if (m.patch) {
            const st = m.el.style;
            st.transitionProperty = m.patch.p;
            st.transitionDuration = m.patch.d;
            st.transitionDelay = m.patch.de;
            st.transitionTimingFunction = m.patch.t;
            m.patch = null;
        }
    }

    function resetMagnets(unpatch) {
        for (const m of magnets) {
            m.s.x = m.s.y = m.s.vx = m.s.vy = 0;
            if (unpatch) unpatchMagnet(m);
            else { m.el.style.removeProperty('transform'); written.delete(m.el); }
        }
        if (unpatch) magnets = [];
    }

    // Cached "home" centers: the rect minus our own pull, so the zone stays put
    // while the element leans toward the pointer.
    // (post-frame only, see post())
    function measureMagnets() {
        magDirty = false;
        const sy = window.scrollY;
        for (const m of magnets) {
            if (!m.vis) continue;
            const r = m.el.getBoundingClientRect();
            m.w = r.width;
            m.h = r.height;
            m.cx = r.left + r.width / 2 - m.s.x;
            m.cy = r.top + r.height / 2 - m.s.y;
            m.sy = sy;
        }
    }

    function stepMagnets(dt) {
        let busy = false;
        const live = !hidden && !termOpen && mode !== 'native';
        for (const m of magnets) {
            let tx = 0;
            let ty = 0;
            if (live && m.vis && m.w > 0) {
                const dx = px - m.cx;
                const dy = py - (m.fixed ? m.cy : m.cy - (ctx.scroll.y - m.sy));
                // zone: ~1.4× the element's size (+12px so tiny links still pull)
                const nd = Math.max(Math.abs(dx) / (m.w * 0.7 + 12), Math.abs(dy) / (m.h * 0.7 + 12));
                if (nd < 1) {
                    const f = MAG_FACTOR * (1 - smoothstep(0.6, 1, nd)); // fade out at the zone edge
                    tx = dx * f;
                    ty = dy * f;
                    const len = Math.hypot(tx, ty);
                    if (len > m.cap) { tx *= m.cap / len; ty *= m.cap / len; }
                }
            }
            const pulling = tx !== 0 || ty !== 0;
            const settled = step2(m.s, tx, ty, pulling ? SP.magIn : SP.magOut, dt, 0.05);
            if (!settled) busy = true;
            if (settled && m.s.x === 0 && m.s.y === 0) {
                if (written.has(m.el)) { m.el.style.removeProperty('transform'); written.delete(m.el); }
            } else {
                setTransform(m.el, `translate3d(${m.s.x.toFixed(2)}px, ${m.s.y.toFixed(2)}px, 0)`);
            }
        }
        return busy;
    }

    /* ---------- click fx ---------- */

    function clickFx() {
        // pulse: in lock mode the frame itself echoes outward, otherwise a ring
        pulseAnim?.cancel();
        let from;
        let to;
        const L = mode === 'lock' ? lockNow() : null;
        if (L) {
            const w = L.width + PAD * 2;
            const h = L.height + PAD * 2;
            const cx = L.left + L.width / 2;
            const cy = L.top + L.height / 2;
            pulseEl.style.width = w + 'px';
            pulseEl.style.height = h + 'px';
            pulseEl.style.borderRadius = 'var(--cur-lock-r, 4px)';
            const base = `translate3d(${cx}px, ${cy}px, 0)`;
            from = `${base} scale(1, 1) translate(-50%, -50%)`;
            to = `${base} scale(${1 + 22 / w}, ${1 + 22 / h}) translate(-50%, -50%)`;
            // and the brackets punch inward, then spring back
            brS.forEach((s) => {
                const dx = cx - s.x;
                const dy = cy - s.y;
                const len = Math.hypot(dx, dy) || 1;
                s.vx += (dx / len) * 150;
                s.vy += (dy / len) * 150;
            });
        } else {
            pulseEl.style.width = '';
            pulseEl.style.height = '';
            pulseEl.style.borderRadius = '';
            const base = `translate3d(${px}px, ${py}px, 0)`;
            from = `${base} scale(.45) translate(-50%, -50%)`;
            to = `${base} scale(2.1) translate(-50%, -50%)`;
            brS.forEach((s) => {
                const dx = px - s.x;
                const dy = py - s.y;
                const len = Math.hypot(dx, dy) || 1;
                s.vx += (dx / len) * 120;
                s.vy += (dy / len) * 120;
            });
        }
        // per-keyframe easing: position eases out over the whole run while
        // opacity holds first and fades late (one shared curve fades too soon)
        const out = 'cubic-bezier(.16, 1, .3, 1)';
        pulseAnim = pulseEl.animate(
            [{ transform: from, opacity: 0.95, easing: out }, { opacity: 0.7, offset: 0.4 }, { transform: to, opacity: 0 }],
            { duration: 560 },
        );

        // sparks: 8 short streaks flying out from the pointer (compositor-only)
        sparkAnims.forEach((a) => a.cancel());
        const n = sparks.length;
        const turn = Math.random() * 360;
        sparkAnims = sparks.map((s, i) => {
            const deg = turn + (i / n) * 360 + (Math.random() - 0.5) * 28;
            const r0 = 7;
            const r1 = 22 + Math.random() * 18;
            const base = `translate3d(${px}px, ${py}px, 0) rotate(${deg.toFixed(1)}deg)`;
            return s.animate([
                { transform: `${base} translate(-50%, ${-r0}px) scale(1, 1)`, opacity: 1, easing: out },
                { opacity: 1, offset: 0.45 },
                { transform: `${base} translate(-50%, ${-r1.toFixed(1)}px) scale(1, .2)`, opacity: 0 },
            ], { duration: 420 + Math.random() * 220 });
        });
    }

    /* ---------- the loop ---------- */

    function kick() {
        if (!raf && enabled && !document.hidden) raf = requestAnimationFrame(tick);
    }

    function placeBox(springs, x0, y0, x1, y1) {
        springs[0].x = x0; springs[0].y = y0;
        springs[1].x = x1; springs[1].y = y0;
        springs[2].x = x0; springs[2].y = y1;
        springs[3].x = x1; springs[3].y = y1;
    }

    function tick(now) {
        raf = 0;
        if (!enabled) return;
        let dt = lastT ? (now - lastT) / 1000 : 1 / 60;
        lastT = now;
        if (!(dt > 0)) dt = 1 / 60;
        dt = Math.min(dt, 1 / 30);

        /* no layout reads here: rects come from cache + ctx.scroll.y; fresh
           reads are queued for the post-frame task */
        if (mode === 'lock' && lockEl && !lockEl.isConnected) applyMode('idle', null);
        if ((magnets.length && magDirty) || hitPending || (mode === 'lock' && lockTrack > 0)) queuePost();
        const L = mode === 'lock' ? lockNow() : null;

        /* simulate */
        let busy = now - lastMove < 80; // pointer still moving

        const tight = mode === 'text' || mode === 'lock';
        if (!step2(ringS, px, py, tight ? SP.ringTight : SP.ring, dt)) busy = true;

        if (!step1(scaleS, pressed ? 0.66 : 1, SP.scale, dt)) busy = true;

        // brackets
        let x0, y0, x1, y1;
        let brSpring = now - unlockAt < 450 ? SP.brLock : SP.brIdle;
        if (L) {
            x0 = L.left - PAD;
            y0 = L.top - PAD;
            x1 = L.right + PAD;
            y1 = L.bottom + PAD;
            brSpring = SP.brLock;
            if (lockTrack > 0) busy = true; // keep following while it moves
        } else {
            const h = HALF[mode] || HALF.idle;
            x0 = ringS.x - h;
            y0 = ringS.y - h;
            x1 = ringS.x + h;
            y1 = ringS.y + h;
        }
        if (!step2(brS[0], x0, y0, brSpring, dt)) busy = true;
        if (!step2(brS[1], x1, y0, brSpring, dt)) busy = true;
        if (!step2(brS[2], x0, y1, brSpring, dt)) busy = true;
        if (!step2(brS[3], x1, y1, brSpring, dt)) busy = true;

        // label: under the frame when locked, else trailing the pointer
        let lx;
        let ly;
        if (L) {
            lx = x0;
            ly = y1 + 7;
            if (ly + labelH > vh - 6) ly = y0 - 7 - labelH;
        } else {
            lx = px + 22;
            ly = py + 18;
            if (lx + labelW > vw - 6) lx = px - 22 - labelW;
            if (ly + labelH > vh - 6) ly = py - 18 - labelH;
        }
        lx = Math.max(6, Math.min(vw - labelW - 6, lx));
        ly = Math.max(6, Math.min(vh - labelH - 6, ly));
        if (!step2(labelS, lx, ly, SP.label, dt)) busy = true;

        if (tickLabel(now)) busy = true;
        if (stepMagnets(dt)) busy = true;

        /* writes */
        setTransform(dot, `translate3d(${Math.round(px)}px, ${Math.round(py)}px, 0) translate(-50%, -50%)`);

        // squash & stretch: the ring smears along its velocity when flung
        let stretch = '';
        if (mode === 'idle') {
            const v = Math.hypot(ringS.vx, ringS.vy);
            if (v > 80) {
                const s = Math.min(v / 4200, 0.2);
                const a = Math.atan2(ringS.vy, ringS.vx).toFixed(3);
                stretch = ` rotate(${a}rad) scale(${(1 + s).toFixed(3)}, ${(1 - s * 0.45).toFixed(3)}) rotate(${-a}rad)`;
            }
        }
        setTransform(ring, `translate3d(${Math.round(ringS.x)}px, ${Math.round(ringS.y)}px, 0)${stretch} scale(${scaleS.x.toFixed(3)}) translate(-50%, -50%)`);

        for (let i = 0; i < 4; i++) {
            setTransform(brs[i], `translate3d(${Math.round(brS[i].x)}px, ${Math.round(brS[i].y)}px, 0)`);
        }
        setTransform(label, `translate3d(${Math.round(labelS.x)}px, ${Math.round(labelS.y)}px, 0)`);

        if (busy) raf = requestAnimationFrame(tick);
        else lastT = 0; // asleep: next wake starts with a fresh dt
    }

    /* ---------- wiring ---------- */

    ctx.on('fx', sync);
    ctx.on('terminal', (d) => {
        termOpen = !!(d && d.open);
        applyPause();
    });
    ctx.on('ready', () => { if (enabled) collectMagnets(); });
    // boot overlay up (first visit exit, terminal `reboot` replay) or gone
    new MutationObserver(() => {
        const b = root.hasAttribute('data-boot');
        if (b === booting) return;
        booting = b;
        applyPause();
    }).observe(root, { attributes: true, attributeFilter: ['data-boot'] });
    fineMQ.addEventListener?.('change', sync);
    forcedMQ.addEventListener?.('change', sync);
    document.fonts?.ready.then(() => { if (enabled) { measureIdleLabel(); magDirty = true; kick(); } });

    // The boot overlay sits above the cursor layer, so take over the cursor only
    // once the intro may start.
    ctx.bootDone.then(() => {
        booted = true;
        sync();
    });

    return {
        get active() { return enabled; },
        get mode() { return mode; },
        refresh() { if (enabled) { collectMagnets(); kick(); } },
    };
}
