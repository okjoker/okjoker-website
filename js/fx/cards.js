/* ==========================================================================
   cards.js — pointer-reactive glass cards (every [data-tilt] card).

   - Tilt: the card leans toward a fine pointer (perspective rotateX/rotateY).
     Tall cards lean less (≈7° scaled by 360/height); .card-xl barely moves.
     A press adds scale(.99) and holds the tilt still so text selection is calm.
   - Spotlight: --mx/--my (px, card-local) and --spot (0..1) on the card;
     cards.css turns them into a soft accent wash + a lit 1px border ring.
   - Proximity: cards near (not under) the pointer get a faint border light
     aimed at it, so the whole grid reads as lit by the cursor.
   - Glare: an injected span.card-glare sheen that slides against the tilt.
   - Touch: no tilt; a short spotlight flash where a tap lands.

   Performance: one rAF loop that only runs while something is easing and
   stops once every card has settled. Card rects are cached (viewport rect +
   the scrollY it was read at) and re-read only when stale: resize, scroll
   end, a card resizing or finishing a transition, hover start. Visibility
   comes from an IntersectionObserver, so only on-screen cards are considered.
   fx off: listeners and observers are detached and every inline style goes.
   ========================================================================== */

const PERSPECTIVE = 1100; // px
const TILT_MAX = 7;       // deg, for cards up to TILT_REF_H tall
const TILT_REF_H = 360;   // px: taller cards lean max * 360 / height
const TILT_REF_W = 560;   // px: very wide cards lean less around the vertical axis
const TILT_MIN = 1;       // deg floor
const TILT_XL = 1.2;      // deg cap for .card-xl (the very tall Work card)
const PRESS = 0.99;       // scale while the primary button is down
const PROX_R = 320;       // px: reach of the proximity border glow
const PROX_SPOT = 0.7;    // --spot of a card right next to the pointer
const SLACK = 4;          // px of hover hysteresis, so a tilted edge can't flicker

// easing per 60Hz frame; k() makes them frame-rate independent
const E_TILT = 0.11;
const E_POS = 0.35;
const E_SCALE = 0.28;
const E_IN = 0.16;
const E_OUT = 0.085;
const E_FLASH = 0.06;

const k = (e, dt) => 1 - Math.pow(1 - e, dt / 16.667);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function makeCard(el) {
    let glare = el.querySelector(':scope > .card-glare');
    if (!glare) {
        glare = document.createElement('span');
        glare.className = 'card-glare';
        glare.setAttribute('aria-hidden', 'true');
        el.append(glare);
    }
    return {
        el,
        glare,
        xl: el.classList.contains('card-xl'),
        // cached geometry: viewport rect at scrollY = sy
        x: 0, y: 0, w: 1, h: 1, sy: 0,
        stale: true,
        visible: false,
        maxX: TILT_MAX,
        maxY: TILT_MAX,
        // targets and eased values
        tRx: 0, tRy: 0, tS: 1, tSpot: 0, tHover: 0, tMx: 0, tMy: 0,
        rx: 0, ry: 0, s: 1, spot: 0, hover: 0, mx: 0, my: 0,
        fade: E_OUT,
        active: false,
        tilting: false,
        pressed: false,
        out: {}, // last written values, to skip no-op style writes
    };
}

export default function init(ctx) {
    const cards = Array.from(document.querySelectorAll('[data-tilt]'), makeCard);
    if (!cards.length) return null;
    const byEl = new Map(cards.map((c) => [c.el, c]));
    let canHas = false;
    try { canHas = CSS.supports('selector(:has(:focus-visible))'); } catch (e) { /* old engine */ }

    let on = false;
    let raf = 0;
    let last = 0;
    let ac = null;
    let io = null;
    let ro = null;
    let px = 0;
    let py = 0;
    let inside = false;      // a hovering (non-touch) pointer is in the window
    let kind = 'mouse';
    let hovered = null;
    let dirty = false;       // pointer or scroll moved since the last frame
    let scrollTimer = 0;
    let tap = null;
    let overHeader = false;  // pointer over the fixed header pill: no proximity glow through it

    /* ---------- geometry (read only when stale) ---------- */

    function measure(c) {
        const el = c.el;
        const r = el.getBoundingClientRect();
        // layout size ignores our own transform; centre comes from the visual
        // rect so scroll-driven `translate` (parallax, reveals) is included
        const w = el.offsetWidth || r.width || 1;
        const h = el.offsetHeight || r.height || 1;
        c.w = w;
        c.h = h;
        c.x = r.left + (r.width - w) / 2;
        c.y = r.top + (r.height - h) / 2;
        c.sy = ctx.scroll.y; // main's scroll listener keeps it current before any rAF: no layout read
        c.stale = false;
        const base = Math.max(TILT_MIN, TILT_MAX * Math.min(1, TILT_REF_H / h));
        let mx = base;
        let my = Math.min(base, Math.max(TILT_MIN, TILT_MAX * Math.min(1, TILT_REF_W / w)));
        if (c.xl) {
            mx = Math.min(mx, TILT_XL);
            my = Math.min(my, TILT_XL);
        }
        c.maxX = mx;
        c.maxY = my;
    }

    function markStale() {
        for (const c of cards) c.stale = true;
    }

    /* ---------- loop ---------- */

    function kick() {
        if (raf || !on) return;
        last = performance.now();
        raf = requestAnimationFrame(frame);
    }

    function frame(now) {
        raf = 0;
        if (!on) return;
        const dt = clamp(now - last, 1, 50);
        last = now;
        if (dirty) {
            dirty = false;
            retarget();
        }
        let busy = false;
        for (const c of cards) if (c.active && step(c, dt)) busy = true;
        if (busy) raf = requestAnimationFrame(frame);
    }

    function wake(c) {
        if (c.active) return;
        c.active = true;
        // the light starts at its target, or at the centre where a keyboard
        // focus glow is already showing
        c.mx = c.tMx;
        c.my = c.tMy;
        if (canHas && c.el.matches(':has(:focus-visible)')) {
            c.mx = c.w / 2;
            c.my = c.h / 2;
        }
    }

    // Pointer/scroll changed: recompute every relevant card's targets from
    // cached rects (pure math; reads layout only for stale, visible cards).
    function retarget() {
        const sy = ctx.scroll.y;
        const live = inside && kind !== 'touch' && !ctx.booting;
        const tilt = live && ctx.finePointer;
        if (!live) hovered = null;
        for (const c of cards) {
            if (!c.visible && !c.active && c !== hovered) continue;
            if (c.stale) measure(c);
            const lx = px - c.x;
            const ly = py - (c.y - (sy - c.sy));
            if (c === hovered && (lx < -SLACK || ly < -SLACK || lx > c.w + SLACK || ly > c.h + SLACK)) {
                hovered = null;
            }
            if (c === hovered) {
                if (!c.pressed) {
                    c.tRx = tilt ? (0.5 - clamp(ly / c.h, 0, 1)) * c.maxX : 0;
                    c.tRy = tilt ? (clamp(lx / c.w, 0, 1) - 0.5) * c.maxY : 0;
                }
                c.tSpot = 1;
                c.tHover = 1;
                c.tMx = lx;
                c.tMy = ly;
                c.fade = E_OUT;
                wake(c);
                continue;
            }
            c.tRx = 0;
            c.tRy = 0;
            c.tHover = 0;
            if (c.pressed) {
                c.pressed = false;
                c.tS = 1;
            }
            let p = 0;
            if (live && c.visible && !overHeader) {
                const dx = Math.max(-lx, 0, lx - c.w);
                const dy = Math.max(-ly, 0, ly - c.h);
                const d = Math.sqrt(dx * dx + dy * dy);
                if (d < PROX_R) {
                    const f = 1 - d / PROX_R;
                    p = PROX_SPOT * f * f;
                }
            }
            c.tSpot = p;
            if (p > 0) {
                c.tMx = lx;
                c.tMy = ly;
                c.fade = E_OUT;
                wake(c);
            }
        }
    }

    function step(c, dt) {
        const a = k(E_TILT, dt);
        c.rx += (c.tRx - c.rx) * a;
        c.ry += (c.tRy - c.ry) * a;
        c.s += (c.tS - c.s) * k(E_SCALE, dt);
        c.spot += (c.tSpot - c.spot) * k(c.tSpot > c.spot ? E_IN : c.fade, dt);
        c.hover += (c.tHover - c.hover) * k(c.tHover > c.hover ? E_IN : E_OUT, dt);
        const b = k(E_POS, dt);
        c.mx += (c.tMx - c.mx) * b;
        c.my += (c.tMy - c.my) * b;

        const tiltDone = Math.abs(c.tRx - c.rx) < 0.004 && Math.abs(c.tRy - c.ry) < 0.004
            && Math.abs(c.tS - c.s) < 0.0002;
        const lightDone = Math.abs(c.tSpot - c.spot) < 0.005 && Math.abs(c.tHover - c.hover) < 0.005;
        const atRest = c.tRx === 0 && c.tRy === 0 && c.tS === 1 && c.tSpot === 0 && c.tHover === 0;
        if (tiltDone && lightDone && atRest) {
            rest(c);
            return false;
        }
        const settled = tiltDone && lightDone && Math.abs(c.tMx - c.mx) < 0.25 && Math.abs(c.tMy - c.my) < 0.25;
        if (settled) {
            c.rx = c.tRx; c.ry = c.tRy; c.s = c.tS;
            c.spot = c.tSpot; c.hover = c.tHover;
            c.mx = c.tMx; c.my = c.tMy;
        }
        paint(c);
        return !settled;
    }

    function put(el, prop, val, o, key) {
        if (o[key] === val) return;
        o[key] = val;
        el.style.setProperty(prop, val);
    }

    function paint(c) {
        const el = c.el;
        const o = c.out;
        const tilted = c.tRx !== 0 || c.tRy !== 0 || c.tS !== 1
            || Math.abs(c.rx) > 0.004 || Math.abs(c.ry) > 0.004 || Math.abs(c.s - 1) > 0.0002;
        if (tilted) {
            if (!c.tilting) {
                c.tilting = true;
                el.classList.add('is-tilting');
            }
            const sc = Math.abs(c.s - 1) > 0.0002 ? ` scale(${c.s.toFixed(4)})` : '';
            put(el, 'transform',
                `perspective(${PERSPECTIVE}px) rotateX(${c.rx.toFixed(3)}deg) rotateY(${c.ry.toFixed(3)}deg)${sc}`, o, 't');
        } else if (c.tilting) {
            c.tilting = false;
            el.classList.remove('is-tilting');
            el.style.removeProperty('transform');
            o.t = '';
        }
        put(el, '--mx', `${c.mx.toFixed(1)}px`, o, 'mx');
        put(el, '--my', `${c.my.toFixed(1)}px`, o, 'my');
        put(el, '--spot', c.spot.toFixed(3), o, 'sp');
        // glare: only while hovered; slides opposite to the lean
        const g = c.glare;
        put(g, 'opacity', c.hover.toFixed(3), o, 'go');
        put(g, '--gx', clamp(-c.ry / (c.maxY / 2), -1, 1).toFixed(3), o, 'gx');
        put(g, '--gy', clamp(c.rx / (c.maxX / 2), -1, 1).toFixed(3), o, 'gy');
    }

    function rest(c) {
        c.active = false;
        c.tilting = false;
        c.pressed = false;
        c.rx = c.ry = c.tRx = c.tRy = 0;
        c.s = c.tS = 1;
        c.spot = c.tSpot = c.hover = c.tHover = 0;
        c.fade = E_OUT;
        c.out = {};
        const s = c.el.style;
        s.removeProperty('transform');
        s.removeProperty('--mx');
        s.removeProperty('--my');
        s.removeProperty('--spot');
        c.el.classList.remove('is-tilting');
        const g = c.glare.style;
        g.removeProperty('opacity');
        g.removeProperty('--gx');
        g.removeProperty('--gy');
    }

    /* ---------- input ---------- */

    function cardOf(target) {
        return target instanceof Element ? byEl.get(target.closest('[data-tilt]')) : undefined;
    }

    function onMove(e) {
        kind = e.pointerType || 'mouse';
        if (kind === 'touch') {
            if (inside || hovered) {
                inside = false;
                hovered = null;
                dirty = true;
                kick();
            }
            return;
        }
        px = e.clientX;
        py = e.clientY;
        inside = true;
        overHeader = e.target instanceof Element && !!e.target.closest('.site-header');
        const c = cardOf(e.target);
        if (c) {
            if (c !== hovered) {
                hovered = c;
                c.stale = true; // fresh rect on hover start
            }
        } else if (hovered && !(e.target instanceof Node && e.target.contains(hovered.el))) {
            // over something that isn't the card's own backdrop (header, overlay):
            // let go. Over an ancestor (a tilted edge pulled away) the rect decides.
            hovered = null;
        }
        dirty = true;
        kick();
    }

    function onDown(e) {
        const c = cardOf(e.target);
        if (e.pointerType === 'touch') {
            tap = c ? { c, x: e.clientX, y: e.clientY, t: e.timeStamp, id: e.pointerId } : null;
            return;
        }
        if (e.button !== 0 || !c || c !== hovered) return;
        c.pressed = true; // holds the tilt still while selecting text
        c.tS = PRESS;
        kick();
    }

    function release() {
        let any = false;
        for (const c of cards) {
            if (c.pressed) {
                c.pressed = false;
                c.tS = 1;
                any = true;
            }
        }
        if (any) {
            dirty = true;
            kick();
        }
    }

    function flash(c, x, y) {
        measure(c);
        c.tMx = x - c.x;
        c.tMy = y - c.y;
        wake(c);
        c.mx = c.tMx;
        c.my = c.tMy;
        c.spot = Math.max(c.spot, 0.85);
        c.tSpot = 0;
        c.fade = E_FLASH;
        kick();
    }

    function onUp(e) {
        if (tap && e.pointerId === tap.id) {
            const moved = Math.hypot(e.clientX - tap.x, e.clientY - tap.y);
            if (moved < 14 && e.timeStamp - tap.t < 650) flash(tap.c, e.clientX, e.clientY);
            tap = null;
        }
        release();
    }

    function onCancel(e) {
        if (tap && e.pointerId === tap.id) tap = null; // became a scroll
        release();
    }

    function onAway() {
        inside = false;
        hovered = null;
        release();
        dirty = true;
        kick();
    }

    function onOut(e) {
        if (!e.relatedTarget) onAway(); // left the window
    }

    function onScroll() {
        // cards slide under a still pointer: re-aim lights from cached rects
        if (inside || hovered) {
            dirty = true;
            kick();
        }
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
            markStale(); // parallax/reveal translate may have moved things
            if (inside) {
                dirty = true;
                kick();
            }
        }, 160);
    }

    function onResize() {
        markStale();
        dirty = true;
        kick();
    }

    function onSettle(e) {
        const c = byEl.get(e.target);
        if (c && !e.pseudoElement) c.stale = true; // e.g. a reveal transition finished (not a ::before/::after fade)
    }

    function onVisible(entries) {
        for (const en of entries) {
            const c = byEl.get(en.target);
            if (!c) continue;
            c.visible = en.isIntersecting;
            if (c.visible) c.stale = true;
        }
        if (inside) {
            dirty = true;
            kick();
        }
    }

    /* ---------- fx on / off ---------- */

    function enable() {
        if (on) return;
        on = true;
        ac = new AbortController();
        const o = { passive: true, signal: ac.signal };
        window.addEventListener('pointermove', onMove, o);
        window.addEventListener('pointerdown', onDown, o);
        window.addEventListener('pointerup', onUp, o);
        window.addEventListener('pointercancel', onCancel, o);
        window.addEventListener('blur', onAway, o);
        window.addEventListener('scroll', onScroll, o);
        window.addEventListener('resize', onResize, o);
        document.addEventListener('pointerout', onOut, o);
        document.addEventListener('transitionend', onSettle, o);
        document.addEventListener('animationend', onSettle, o);
        if ('IntersectionObserver' in window) {
            io = new IntersectionObserver(onVisible, { rootMargin: '64px 0px' });
        }
        if ('ResizeObserver' in window) {
            ro = new ResizeObserver(markStale);
            ro.observe(document.body);
        }
        for (const c of cards) {
            c.stale = true;
            if (io) io.observe(c.el);
            else c.visible = true;
            if (ro) ro.observe(c.el);
        }
        const p = ctx.pointer;
        if (p && p.inside && p.type !== 'touch') {
            px = p.x;
            py = p.y;
            kind = p.type || 'mouse';
            inside = true;
            dirty = true;
            kick();
        }
    }

    function disable() {
        if (!on) return;
        on = false;
        ac.abort();
        if (io) io.disconnect();
        if (ro) ro.disconnect();
        io = ro = null;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        clearTimeout(scrollTimer);
        hovered = null;
        tap = null;
        inside = false;
        dirty = false;
        for (const c of cards) {
            rest(c);
            c.visible = false;
        }
    }

    ctx.on('fx', () => (ctx.fx ? enable() : disable()));
    ctx.on('ready', () => {
        markStale();
        if (inside) {
            dirty = true;
            kick();
        }
    });
    if (ctx.fx) enable();

    return {
        refresh() {
            markStale();
            dirty = true;
            kick();
        },
        get running() { return raf !== 0; },
        get active() { return cards.filter((c) => c.active).length; },
    };
}
