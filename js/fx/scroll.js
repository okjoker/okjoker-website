/* ==========================================================================
   js/fx/scroll.js — scroll choreography (owned by the scroll module)

   What it drives
     reveals    [data-reveal] get .is-in as they scroll into view (once). Items
                entering together cascade via --reveal-delay; whatever is on
                screen at load waits for ctx.bootDone, then cascades in.
     progress   creates .scroll-progress: 2px gradient bar, glow, bright head,
                one tick per section. CSS scroll-driven animation where
                supported, else JS writes --scroll-p.
     scrollspy  a[data-nav].is-active + aria-current, .nav-indicator vars,
                ctx.emit('section', { id }).
     header     html[data-scrolled] past 40px; .site-header.is-hidden on a quick
                down-scroll past 600px that the visitor made (wheel, touch,
                keys, scrollbar; never a nav jump or other scripted scroll);
                back on any up-scroll, keyboard focus inside it, the mouse at
                the top edge, or an open terminal.
     hero       --hero-p (0..1) + .hero.is-leaving while the hero scrolls away.
     timeline   --timeline-progress on .timeline, .is-passed on its items.
     marquee    scroll velocity -> --marquee-skew per row and the playbackRate
                of each track's CSS animation (scrolling up reverses it).

   How it stays cheap
     All geometry (section tops, timeline nodes, nav links, hero box) is
     measured into plain numbers on load / resize / reflow / fonts.ready, never
     per frame. One rAF loop runs while the page scrolls (or while the marquee
     eases back to cruising speed), reads ctx.scroll, writes only values that
     changed, then stops. Reveals are IntersectionObserver + CSS animations of
     opacity / translate / filter / clip-path, so they run on the compositor
     and never touch `transform` (the cards module owns that).
   ========================================================================== */

const SECTIONS = ['top', 'work', 'projects', 'education', 'contact'];

// reveals
const STEP = 70;          // ms between items that enter the viewport together
const INTRO_STEP = 90;    // the first cascade after boot is a touch more deliberate
const CAP = 420;          // nobody waits longer than this
const REVEAL_MS = 1100;   // longest entrance animation in scroll.css (keep in sync)

// header
const SCROLLED_AT = 40;   // html[data-scrolled]
const HIDE_AFTER = 600;   // the header may auto-hide only below this scrollY
const HIDE_SPEED = 4;     // px per 60Hz frame (ctx.scroll.velocity units)
const HIDE_TRAVEL = 48;   // px of continuous downward travel before hiding
const SHOW_TRAVEL = 6;    // px of upward travel that brings it back
const TOP_EDGE = 72;      // px: the mouse this close to the top shows it
const INPUT_MS = 400;     // a down-scroll hides the header only this soon after real input
const SCROLL_KEYS = new Set([' ', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End']);

// marquee
const SKEW_PER_V = 0.3;   // deg per px/frame of velocity
const SKEW_MAX = 8;       // deg
const RATE_PER_V = 0.2;   // playbackRate added per px/frame
const RATE_MAX = 8;       // fastest speed multiplier

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const docOrder = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);

export default function init(ctx) {
    const root = document.documentElement;
    const q = (s, el = document) => el.querySelector(s);
    const qa = (s, el = document) => Array.from(el.querySelectorAll(s));

    const header = q('.site-header');
    const nav = q('.nav');
    const indicator = nav && q('.nav-indicator', nav);
    const navLinks = qa('a[data-nav]');
    const hero = q('.hero');
    const timeline = q('#work .timeline');
    const tlItems = timeline ? qa('.timeline-item', timeline) : [];
    const marquee = q('.marquee');
    const revealEls = qa('[data-reveal]');

    // Parallax, skew, speed-ups and auto-hide are vestibular triggers: they
    // honour the OS setting even if the visitor forced fx on.
    const motionOK = () => ctx.fx && !ctx.reducedMotion;
    const cssTimeline = !!(window.CSS && CSS.supports && CSS.supports('animation-timeline: scroll()'));

    /* ---------------- progress bar ---------------- */

    const bar = document.createElement('div');
    bar.className = 'scroll-progress';
    bar.setAttribute('aria-hidden', 'true');
    bar.innerHTML = '<div class="scroll-progress-fill"></div>'
        + SECTIONS.slice(1).map((id) => `<i class="scroll-progress-tick" data-tick="${id}"></i>`).join('')
        + '<div class="scroll-progress-head"></div>';
    document.body.appendChild(bar);
    const ticks = qa('.scroll-progress-tick', bar).map((el) => ({ el, id: el.dataset.tick }));

    /* ---------------- state ---------------- */

    // geometry: absolute page Y / px, refreshed by measure() only
    const geo = { vh: innerHeight, max: 1, pad: 0, sections: [], heroTop: 0, heroH: 1, tlTop: 0, tlH: 1, nodes: [], links: new Map(), gap: -1 };
    // last written values, so frames only touch what changed
    const st = { y: ctx.scroll.y, down: 0, up: 0, scrolled: null, hidden: false, active: null, heroP: -1, leaving: null, tlP: -1, progress: -1 };
    let terminalOpen = false;
    let focusLock = false;
    // When the visitor last drove the page. Nav clicks, back/forward, the
    // terminal's `open` and reflows also scroll, but must leave the header alone.
    let userScrollUntil = 0;
    let dragging = false;     // a held pointer: the scrollbar, or a touch drag
    // Scroll velocity in px per 60Hz frame (+ = down), measured from frame
    // deltas here rather than ctx.scroll.velocity, which spikes on the first
    // frame of every scroll (see report).
    let vel = 0;

    /* ---------------- measure (layout reads live here, not in frames) ---------------- */

    function measure() {
        // reads
        const sy = window.scrollY;
        const vh = window.innerHeight;
        const max = Math.max(1, root.scrollHeight - vh);
        const sections = [];
        for (const id of SECTIONS) {
            const el = document.getElementById(id);
            if (el) sections.push({ id, top: el.getBoundingClientRect().top + sy });
        }
        sections.sort((a, b) => a.top - b.top);

        let heroTop = 0, heroH = 1;
        if (hero) {
            const r = hero.getBoundingClientRect();
            heroTop = r.top + sy;
            heroH = Math.max(1, r.height);
        }

        let tlTop = 0, tlH = 1, nodes = [];
        if (timeline) {
            const r = timeline.getBoundingClientRect();
            tlTop = r.top + sy;
            tlH = Math.max(1, r.height);
            nodes = tlItems.map((item) => {
                const node = item.querySelector('.timeline-node');
                let nr = node && node.getBoundingClientRect();
                if (!nr || (!nr.width && !nr.height)) nr = { top: item.getBoundingClientRect().top + 24, height: 0 };
                const prev = geo.nodes.find((n) => n.item === item);
                return { item, y: nr.top + nr.height / 2 + sy, passed: prev ? prev.passed : null };
            });
        }

        const links = new Map();
        if (nav) {
            let navRect = null;
            for (const a of navLinks) {
                if (a.offsetParent === nav) {
                    links.set(a.dataset.nav, { x: a.offsetLeft, w: a.offsetWidth });
                } else {
                    navRect = navRect || nav.getBoundingClientRect();
                    const r = a.getBoundingClientRect();
                    links.set(a.dataset.nav, { x: r.left - navRect.left - nav.clientLeft + nav.scrollLeft, w: r.width });
                }
            }
        }

        // Anchors: html's scroll-padding-top (stylist) already clears the
        // header; add a scroll-margin only if the header is taller than that.
        let gap = 0;
        if (header) {
            const bottom = (parseFloat(getComputedStyle(header).top) || 0) + header.offsetHeight;
            const pad = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
            gap = Math.max(0, Math.round(bottom + 16 - pad));
        }

        const padTop = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
        Object.assign(geo, { vh, max, pad: padTop + gap, sections, heroTop, heroH, tlTop, tlH, nodes, links });

        // writes
        for (const t of ticks) {
            const s = sections.find((x) => x.id === t.id);
            if (!s) continue;
            // the scroll position where this section becomes active (see updateSpy)
            let y = s.top - vh / 2;
            if (y > max - vh / 2) y = (s.top + max - vh) / 2;
            t.el.style.setProperty('--at', clamp(y / max, 0, 0.998).toFixed(4));
        }
        if (gap !== geo.gap) {
            geo.gap = gap;
            root.style.setProperty('--scroll-anchor-gap', `${gap}px`);
        }
    }

    let measureRaf = 0;
    function scheduleMeasure() {
        if (measureRaf) return;
        measureRaf = requestAnimationFrame(() => {
            measureRaf = 0;
            measure();
            update(true);
            placeIndicator(true);
        });
    }

    /* ---------------- per-frame updates (no layout reads) ---------------- */

    function update(force) {
        const y = ctx.scroll.y;

        const scrolled = y > SCROLLED_AT;
        if (scrolled !== st.scrolled) {
            st.scrolled = scrolled;
            root.toggleAttribute('data-scrolled', scrolled);
        }

        updateHeader(y);
        updateSpy(y);
        updateHero(y, force);
        updateTimeline(y, force);
        updateProgress(force);
        return updateMarquee(force);
    }

    // header ---------------------------------------------------------------
    function setHidden(hidden) {
        if (!header || hidden === st.hidden) return;
        st.hidden = hidden;
        header.classList.toggle('is-hidden', hidden);
    }

    function updateHeader(y) {
        const dy = y - st.y;
        st.y = y;
        const byVisitor = dragging || performance.now() < userScrollUntil;
        // only the visitor's own travel counts, so a nav jump can't pre-load it
        if (dy > 0) { st.down = byVisitor ? st.down + dy : 0; st.up = 0; } else if (dy < 0) { st.up -= dy; st.down = 0; }
        if (!motionOK() || terminalOpen || focusLock || y < HIDE_AFTER) setHidden(false);
        else if (st.up > SHOW_TRAVEL) setHidden(false);
        else if (st.down > HIDE_TRAVEL && vel > HIDE_SPEED) {
            const p = ctx.pointer;
            const pointerOnHeader = p.inside && p.type === 'mouse' && p.y < TOP_EDGE;
            if (byVisitor && !pointerOnHeader) setHidden(true);
        }
    }

    // scrollspy ------------------------------------------------------------
    function updateSpy(y) {
        const { sections, vh } = geo;
        if (!sections.length) return;
        // The viewport-centre line, pushed toward the bottom edge during the
        // last half-screen of scroll so the final (short) section can win.
        const line = y + vh * 0.5 + Math.max(0, vh * 0.5 - (ctx.scroll.max - y));
        let id = sections[0].id;
        for (const s of sections) if (s.top <= line + 1) id = s.id;
        if (id !== st.active) setActive(id);
    }

    function setActive(id) {
        st.active = id;
        for (const a of navLinks) {
            const on = a.dataset.nav === id;
            a.classList.toggle('is-active', on);
            if (on) a.setAttribute('aria-current', 'true');
            else a.removeAttribute('aria-current');
        }
        const idx = SECTIONS.indexOf(id);
        for (const t of ticks) t.el.classList.toggle('is-on', SECTIONS.indexOf(t.id) <= idx);
        placeIndicator(false);
        ctx.emit('section', { id });
    }

    function placeIndicator(snap) {
        if (!indicator) return;
        const g = geo.links.get(st.active);
        if (!g || g.w <= 0) {
            indicator.classList.remove('is-visible');
            return;
        }
        // First appearance (or a re-measure): jump into place instead of
        // sliding in from wherever the pill last was.
        const jump = snap || !indicator.classList.contains('is-visible');
        if (jump) indicator.style.transition = 'none';
        indicator.style.setProperty('--ind-x', `${g.x}px`);
        indicator.style.setProperty('--ind-w', `${g.w}px`);
        if (jump) {
            void getComputedStyle(indicator).translate; // commit the jump before transitions return
            indicator.style.transition = '';
        }
        indicator.classList.add('is-visible');
    }

    // hero -----------------------------------------------------------------
    function updateHero(y, force) {
        if (!hero) return;
        const p = motionOK() ? clamp((y - geo.heroTop) / geo.heroH, 0, 1) : 0;
        if (!force && Math.abs(p - st.heroP) < 0.0005) return;
        st.heroP = p;
        hero.style.setProperty('--hero-p', p.toFixed(4));
        const leaving = p > 0;
        if (leaving !== st.leaving) {
            st.leaving = leaving;
            hero.classList.toggle('is-leaving', leaving);
        }
    }

    // timeline -------------------------------------------------------------
    function updateTimeline(y, force) {
        if (!timeline) return;
        const line = y + geo.vh * 0.5;
        const live = ctx.fx; // fx off: the finished state
        const p = live ? clamp((line - geo.tlTop) / geo.tlH, 0, 1) : 1;
        if (force || Math.abs(p - st.tlP) >= 0.0005) {
            st.tlP = p;
            timeline.style.setProperty('--timeline-progress', p.toFixed(4));
        }
        for (const n of geo.nodes) {
            const passed = !live || n.y <= line;
            if (passed !== n.passed) {
                n.passed = passed;
                n.item.classList.toggle('is-passed', passed);
            }
        }
    }

    // progress fallback ----------------------------------------------------
    function updateProgress(force) {
        if (cssTimeline) return;
        const p = ctx.scroll.progress;
        if (!force && Math.abs(p - st.progress) < 0.0005) return;
        st.progress = p;
        bar.style.setProperty('--scroll-p', p.toFixed(4));
    }

    // marquee --------------------------------------------------------------
    const rows = marquee ? qa('.marquee-row', marquee).map((row) => ({
        row,
        track: q('.marquee-track', row),
        sign: row.dataset.direction === 'right' ? -1 : 1, // lean forward along its travel
        anim: null,
        rate: NaN,
        skew: NaN,
    })) : [];
    let mVisible = true;
    let mDir = 1;   // last scroll direction: +1 down, -1 up
    let mRate = 1;  // eased playbackRate
    let mSkew = 0;  // eased skew (deg) for a row that travels left

    function acquireAnims() {
        for (const r of rows) {
            const list = r.track && r.track.getAnimations ? r.track.getAnimations() : [];
            r.anim = list.find((a) => /marquee/i.test(a.animationName || '')) || list[0] || null;
            r.rate = NaN;
            // Scrolling up plays the loop backwards, and a CSS animation that
            // runs back to time 0 finishes and stops for good. Start it far
            // from 0; every iteration looks the same, so nothing jumps.
            const timing = r.anim && r.anim.effect && r.anim.effect.getComputedTiming();
            const loop = timing && Number(timing.duration);
            if (loop > 0 && (r.anim.currentTime || 0) < loop * 500) {
                r.anim.currentTime = (r.anim.currentTime || 0) + loop * 1000;
            }
        }
    }

    function applyMarquee() {
        for (const r of rows) {
            if (r.anim && !(Math.abs(r.rate - mRate) <= 0.002)) { // NaN = never set
                r.anim.playbackRate = mRate; // keeps currentTime, so no jump
                r.rate = mRate;
            }
            const s = Math.round(r.sign * mSkew * 100) / 100;
            if (s !== r.skew) {
                r.skew = s;
                r.row.style.setProperty('--marquee-skew', `${s}deg`);
            }
        }
    }

    function updateMarquee(force) {
        if (!rows.length) return false;
        let tRate = 1, tSkew = 0;
        if (!ctx.fx) {
            tRate = 0;
        } else if (motionOK()) {
            const v = vel;
            if (Math.abs(v) > 0.5) mDir = v > 0 ? 1 : -1;
            tRate = mDir * Math.min(RATE_MAX, 1 + Math.abs(v) * RATE_PER_V);
            tSkew = clamp(v * SKEW_PER_V, -SKEW_MAX, SKEW_MAX);
        }
        // fx off, or offscreen: no easing work, just land on the target
        const snap = !ctx.fx || !mVisible;
        mRate = snap ? tRate : mRate + (tRate - mRate) * 0.1;
        mSkew = snap ? tSkew : mSkew + (tSkew - mSkew) * 0.16;
        const settled = Math.abs(tRate - mRate) < 0.004 && Math.abs(tSkew - mSkew) < 0.02;
        if (settled) { mRate = tRate; mSkew = tSkew; }
        if (mVisible || force) applyMarquee();
        return !settled;
    }

    /* ---------------- the loop: runs while scrolling or easing, then stops ---------------- */

    let raf = 0;
    let lastScrollAt = -1e9;
    let frameErrorLogged = false;
    let lastFrameAt = 0;
    let lastFrameY = ctx.scroll.y;

    function frame(now) {
        raf = 0;
        const y = ctx.scroll.y;
        const dt = now - lastFrameAt;
        // first frame after idle (dt huge) or a duplicate timestamp: no sample
        const inst = dt > 4 && dt < 100 ? ((y - lastFrameY) / dt) * 16.667 : 0;
        vel = clamp(vel + (inst - vel) * 0.3, -80, 80);
        if (Math.abs(vel) < 0.05) vel = 0;
        lastFrameAt = now;
        lastFrameY = y;
        let busy = vel !== 0;
        try {
            busy = update(false) || busy;
        } catch (err) {
            if (!frameErrorLogged) console.error('[okj] scroll: frame failed', err);
            frameErrorLogged = true;
        }
        if (busy || now - lastScrollAt < 150) raf = requestAnimationFrame(frame);
    }

    function wake() {
        if (!raf) raf = requestAnimationFrame(frame);
    }

    window.addEventListener('scroll', () => {
        lastScrollAt = performance.now();
        wake();
    }, { passive: true });

    /* ---------------- reveals ---------------- */

    let io = null;
    let ioFull = null;
    let introDone = false;
    const waiting = new Set(); // intersected before bootDone
    let nextSlot = 0;          // earliest start time for the next cascaded item

    function markIn(el, delay, instant) {
        if (el.classList.contains('is-in')) return;
        el.style.setProperty('--reveal-delay', `${Math.round(delay)}ms`);
        if (instant) el.classList.add('reveal-done');
        el.classList.add('is-in');
        if (io) io.unobserve(el);
        if (ioFull) ioFull.unobserve(el);
        if (instant) return;
        // Drop the entrance animation once it has played, so it never
        // shadows any later `animation` the stylist/cards put on the element.
        setTimeout(() => el.classList.add('reveal-done'), delay + REVEAL_MS + 80);
        ctx.emit('reveal', { el, delay });
    }

    // Items that arrive together reveal STEP ms apart, in document order; an
    // item arriving while a cascade is still queued joins the end of it.
    function cascade(els, step) {
        const now = performance.now();
        if (nextSlot < now) nextSlot = now;
        els.sort(docOrder);
        for (const el of els) {
            const delay = Math.min(CAP, nextSlot - now);
            markIn(el, delay, false);
            nextSlot = now + delay + step;
        }
    }

    function revealAllNow() {
        for (const el of revealEls) markIn(el, 0, true);
    }

    function failOpen(err) {
        console.error('[okj] scroll: reveals failed, showing everything', err);
        try { if (io) io.disconnect(); if (ioFull) ioFull.disconnect(); } catch (e) { /* ignore */ }
        for (const el of revealEls) el.classList.add('is-in', 'reveal-done');
    }

    const guard = (fn) => (...args) => {
        try { return fn(...args); } catch (err) { failOpen(err); return undefined; }
    };

    function onIntersect(entries) {
        const entering = [];
        for (const e of entries) {
            if (e.isIntersecting && !e.target.classList.contains('is-in')) entering.push(e.target);
        }
        if (!entering.length) return;
        if (!ctx.fx) entering.forEach((el) => markIn(el, 0, true));
        else if (!introDone) entering.forEach((el) => waiting.add(el));
        else cascade(entering, STEP);
    }

    // Did the CSS failsafe (3s) already show everything? (slow load)
    function failsafeFired() {
        const probe = revealEls.find((el) => !el.classList.contains('is-in'));
        if (!probe || !probe.getAnimations) return false;
        return probe.getAnimations().some((a) => a.animationName === 'scroll-reveal-failsafe' && a.playState === 'finished');
    }

    // fx switched back on: whatever is still below the fold gets to animate in.
    function rearmBelowFold() {
        if (!io) return;
        const vh = window.innerHeight;
        for (const el of revealEls) {
            if (el.getBoundingClientRect().top > vh) {
                el.classList.remove('is-in', 'reveal-done');
                io.observe(el);
                if (ioFull) ioFull.observe(el);
            }
        }
    }

    const setupReveals = guard(() => {
        if (!revealEls.length) return;
        if (!('IntersectionObserver' in window)) {
            revealAllNow();
            root.classList.add('reveal-armed');
            return;
        }
        if (ctx.fx && failsafeFired()) {
            // Keep what the visitor can already see as it is; re-hide only
            // what is below the fold (invisible to them) so it can animate.
            const vh = window.innerHeight;
            for (const el of revealEls) if (el.getBoundingClientRect().top < vh) markIn(el, 0, true);
        }
        io = new IntersectionObserver(guard(onIntersect), { rootMargin: '0px 0px -8% 0px', threshold: 0 });
        // Anything fully on screen counts too, even inside the bottom 8% band
        // (the hero's buttons at load, the last items at the end of the page).
        ioFull = new IntersectionObserver(guard(onIntersect), { threshold: 1 });
        if (!ctx.fx) revealAllNow();
        else {
            const vh = window.innerHeight;
            for (const el of revealEls) {
                if (el.classList.contains('is-in')) continue;
                io.observe(el);
                ioFull.observe(el);
                // already on screen at load: part of the intro cascade
                const r = el.getBoundingClientRect();
                if (r.top < vh && r.bottom > 0) waiting.add(el);
            }
        }
        root.classList.add('reveal-armed'); // disarms the CSS failsafe

        ctx.bootDone.then(guard(() => {
            introDone = true;
            const els = [...waiting].filter((el) => !el.classList.contains('is-in'));
            waiting.clear();
            if (!ctx.fx) els.forEach((el) => markIn(el, 0, true));
            else cascade(els, INTRO_STEP);
        }));
    });

    /* ---------------- events ---------------- */

    // Tabbing can reach a link before its card has scrolled in: never leave
    // keyboard focus on something invisible.
    document.addEventListener('focusin', (e) => {
        let el = e.target instanceof Element ? e.target.closest('[data-reveal]') : null;
        for (; el; el = el.parentElement && el.parentElement.closest('[data-reveal]')) {
            if (el.classList.contains('reveal-done')) continue;
            if (!el.classList.contains('is-in')) markIn(el, 0, true);
            else el.classList.add('reveal-done');
            waiting.delete(el);
            // instant: the text module shows its final text, no decrypt
            ctx.emit('reveal', { el, delay: 0, instant: true });
        }
    });

    // the visitor's own scrolling, as opposed to scripted or reflow scrolls
    const userScrolled = () => { userScrollUntil = performance.now() + INPUT_MS; };
    for (const type of ['wheel', 'touchmove']) window.addEventListener(type, userScrolled, { passive: true });
    window.addEventListener('keydown', (e) => { if (SCROLL_KEYS.has(e.key)) userScrolled(); }, { passive: true });
    window.addEventListener('pointerdown', (e) => {
        // a press on the page scrollbar lands outside the root's client box
        if (e.clientX >= root.clientWidth || e.pointerType !== 'mouse') dragging = true;
    }, { passive: true });
    const release = () => { if (dragging) { dragging = false; userScrolled(); } };
    window.addEventListener('pointerup', release, { passive: true });
    window.addEventListener('pointercancel', release, { passive: true });
    window.addEventListener('blur', release);

    ctx.on('fx', ({ on }) => {
        try {
            if (!on) revealAllNow();
            else rearmBelowFold();
        } catch (err) { failOpen(err); }
        // Let the stylesheet settle (fx off removes the marquee animation,
        // fx on creates a fresh one) before grabbing the animations again.
        requestAnimationFrame(() => {
            acquireAnims();
            update(true);
            wake();
        });
    });

    ctx.on('terminal', ({ open }) => {
        terminalOpen = !!open;
        if (terminalOpen) setHidden(false);
    });

    // Modules that loaded after us still want the current section.
    ctx.on('ready', () => {
        if (st.active) ctx.emit('section', { id: st.active });
        scheduleMeasure();
    });

    if (header) {
        header.addEventListener('focusin', (e) => {
            setHidden(false);
            st.down = 0;
            let kb = false;
            try { kb = e.target.matches(':focus-visible'); } catch (err) { kb = true; }
            focusLock = kb; // keyboard users never lose sight of focus
        });
        header.addEventListener('focusout', (e) => {
            if (!header.contains(e.relatedTarget)) focusLock = false;
        });
    }

    window.addEventListener('pointermove', (e) => {
        if (st.hidden && e.pointerType === 'mouse' && e.clientY < TOP_EDGE) {
            st.down = 0;
            setHidden(false);
        }
    }, { passive: true });

    if (marquee && 'IntersectionObserver' in window) {
        new IntersectionObserver((entries) => {
            for (const e of entries) mVisible = e.isIntersecting;
            if (!mVisible) return;
            // coming into view (rare, off the scroll path): revive a track whose
            // CSS animation was replaced or somehow ran out
            if (ctx.fx && rows.some((r) => !r.anim || r.anim.playState !== 'running')) acquireAnims();
            applyMarquee();
        }, { rootMargin: '10% 0px' }).observe(marquee);
    }

    // Resizing (desktop <-> phone widths) reflows every section; keep the
    // topmost visible section and the fraction read into it, not the raw y.
    let resizeAnchor = null;
    let resizeT = 0;
    let resizeW = innerWidth;
    function anchorAt(y) {
        const s = geo.sections;
        if (!s.length) return null;
        const line = y + geo.pad;
        let i = 0;
        for (let k = 0; k < s.length; k++) if (s[k].top <= line + 1) i = k;
        const end = i + 1 < s.length ? s[i + 1].top : s[i].top + Math.max(1, geo.max + geo.vh - s[i].top);
        return { id: s[i].id, f: clamp((line - s[i].top) / Math.max(1, end - s[i].top), 0, 1), top: y <= 1, bottom: y >= geo.max - 2 };
    }
    function restoreAnchor() {
        const a = resizeAnchor;
        resizeAnchor = null;
        if (!a || innerWidth === resizeW || performance.now() < userScrollUntil || dragging) { resizeW = innerWidth; return; }
        resizeW = innerWidth;
        measure();
        const s = geo.sections;
        const i = s.findIndex((x) => x.id === a.id);
        if (i < 0) return;
        const end = i + 1 < s.length ? s[i + 1].top : s[i].top + Math.max(1, geo.max + geo.vh - s[i].top);
        let y = a.top ? 0 : a.bottom ? geo.max : s[i].top + a.f * (end - s[i].top) - geo.pad;
        y = Math.round(clamp(y, 0, geo.max));
        if (Math.abs(y - window.scrollY) > 2) window.scrollTo({ top: y, behavior: 'instant' });
    }
    window.addEventListener('resize', () => {
        // geo and st.y still describe the page before this resize burst
        if (!resizeAnchor) resizeAnchor = anchorAt(st.y);
        clearTimeout(resizeT);
        resizeT = setTimeout(restoreAnchor, 220);
        scheduleMeasure();
    }, { passive: true });
    window.addEventListener('load', scheduleMeasure);
    if ('ResizeObserver' in window) {
        const ro = new ResizeObserver(scheduleMeasure);
        ro.observe(document.body);
        if (header) ro.observe(header);
        if (nav) ro.observe(nav);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleMeasure);
    ctx.bootDone.then(scheduleMeasure);

    /* ---------------- go ---------------- */

    measure();
    acquireAnims();
    update(true);
    setupReveals();

    return {
        refresh: scheduleMeasure,
        reveal: (el) => markIn(el, 0, false),
        get section() { return st.active; },
    };
}
