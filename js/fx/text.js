/* ==========================================================================
   js/fx/text.js — kinetic typography for okjoker.win ("SIGNAL // NOISE")

   Hooks (index.html):
     [data-scramble]        decrypts out of random glyphs once it is revealed;
                            ="hover" also re-scrambles on hover / keyboard focus
     [data-split]           the hero name: .word > .char spans, intro, proximity
                            "breathing" (variable wght/wdth), periodic glitches
     [data-rotate="a|b|c"]  rotating role phrase: scramble transition, animated
                            width, block caret
     [data-typewriter]      dossier lines type out with a caret riding the line

   Accessibility: the real text never leaves the DOM or the accessibility tree.
     Scramble hosts keep their text in .tx-src (made transparent only while the
     aria-hidden .tx-noise overlay plays exactly on top of it, so there is zero
     layout shift and copy/paste still gives the real text). The hero name and
     the rotator expose a .sr-only copy and mark the animated spans aria-hidden.

   html[data-text="on"]  module running: arms the "hidden until animated" states
                         in css/fx/text.css (the pre-JS ones have 3s failsafes).
   Consumes: fx, alert, ctx.bootDone, ctx.pointer, ctx.scroll. Emits nothing.
   API (ctx.modules.text): scramble(el, {mode, duration}), glitch(strength), refresh()
   ========================================================================== */

const GLYPHS = 'ABCDEF0123456789#%&*+=<>/\\|_$@!?';
const KANA = 'ｱｲｳｴｵｶｷｸ';

const rnd = (n) => Math.floor(Math.random() * n);
const pick = (s) => s[rnd(s.length)];
const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);
const smoothstep = (t) => t * t * (3 - 2 * t);
const glyph = (kana = true) => (kana && Math.random() < 0.12 ? pick(KANA) : pick(GLYPHS));
const SPACE = /\s/;

function make(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function fontsReady(ms = 1200) {
    return Promise.race([
        document.fonts ? document.fonts.ready : Promise.resolve(),
        new Promise((r) => setTimeout(r, ms)),
    ]);
}

// Resolves when the scroll module starts revealing `node` (or its nearest
// [data-reveal] ancestor): on its `reveal` event / .is-in class, plus the
// stagger delay the event announced. Resolves at once when nothing will
// reveal it: the scroll module never armed by the time every module settled
// (html[data-ready]); before that it may simply not have loaded yet.
function whenRevealed(node, { root, ctx, revealAt }) {
    const host = node.closest('[data-reveal]');
    if (!host) return Promise.resolve();
    return new Promise((resolve) => {
        let mo = null;
        let off = null;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            mo?.disconnect();
            off?.();
            const wait = (revealAt.get(host) || 0) - performance.now();
            if (wait > 8) setTimeout(resolve, wait);
            else resolve();
        };
        const ok = () => revealAt.has(host) || host.classList.contains('is-in')
            || (!root.classList.contains('reveal-armed') && root.dataset.ready === 'true');
        if (ok()) { finish(); return; }
        mo = new MutationObserver(() => { if (ok()) finish(); });
        mo.observe(host, { attributes: true, attributeFilter: ['class'] });
        mo.observe(root, { attributes: true, attributeFilter: ['class', 'data-ready'] });
        off = ctx.on('reveal', (d) => { if (d && d.el === host) finish(); });
    });
}

// Layout px -> screen px ratio of an element (compensates scale transforms).
function scaleOf(node) {
    const w = node.offsetWidth;
    if (!w) return 1;
    const s = node.getBoundingClientRect().width / w;
    return s > 0.05 && s < 20 ? s : 1;
}

// One shared rAF loop. It only runs while some task is active; a task returns
// true to keep going. A throwing task is dropped and reported.
function createTicker(onError) {
    const tasks = new Set();
    let raf = 0;
    const frame = (now) => {
        raf = 0;
        for (const task of [...tasks]) {
            if (!tasks.has(task)) continue;
            let keep = false;
            try { keep = task(now) === true; } catch (err) { tasks.delete(task); onError(err); continue; }
            if (!keep) tasks.delete(task);
        }
        if (tasks.size && !raf) raf = requestAnimationFrame(frame);
    };
    return {
        add(task) { tasks.add(task); if (!raf) raf = requestAnimationFrame(frame); return task; },
        remove(task) { tasks.delete(task); },
        get size() { return tasks.size; },
    };
}

// If a unit dies half-way through setup, show everything it might have hidden.
function rescue(root) {
    root.querySelectorAll('[data-scramble]').forEach((n) => n.classList.add('tx-done'));
    root.querySelectorAll('[data-split]').forEach((n) => n.classList.add('tx-split', 'tx-in'));
    root.querySelectorAll('[data-typewriter]').forEach((n) => n.classList.add('tw-done'));
    root.querySelectorAll('.hero-rotator').forEach((n) => {
        n.classList.remove('rot-ready');
        n.querySelector('.rot')?.style.removeProperty('--rot-w');
    });
}

export default function init(ctx) {
    const root = document.documentElement;
    const units = [];
    const each = (fn) => units.forEach((u) => {
        try { fn(u); } catch (err) { console.error('[okj] text:', err); }
    });
    const ticker = createTicker((err) => {
        console.error('[okj] text: animation error, snapping to the final state', err);
        each((u) => u.snap?.());
    });
    // scroll emits `reveal` {el, delay} as each [data-reveal] starts animating in
    const revealAt = new WeakMap();
    ctx.on('reveal', (d) => {
        if (!d || !d.el) return;
        revealAt.set(d.el, performance.now() + (+d.delay || 0));
        // instant reveal (keyboard focus went in): final text, no decrypt
        if (d.instant) each((u) => u.settleIn?.(d.el));
    });
    const env = { ctx, root, ticker, revealAt };
    const mount = (label, setup) => {
        try {
            const unit = setup(env);
            if (unit) units.push(unit);
            return unit;
        } catch (err) {
            console.error(`[okj] text: ${label} failed`, err);
            rescue(root);
            return null;
        }
    };

    const scramble = mount('scramble', setupScramble);
    const name = mount('name', setupName);
    mount('rotator', setupRotator);
    mount('typewriter', setupTypewriter);

    root.dataset.text = 'on';

    ctx.on('fx', ({ on }) => each((u) => u.fx?.(on)));
    ctx.on('alert', ({ on }) => each((u) => u.alert?.(on)));
    // printing: snap every effect to its final text (css/fx/text.css also
    // hides the animated layers in print, for print paths with no events)
    window.addEventListener('beforeprint', () => each((u) => u.snap?.()));
    window.addEventListener('afterprint', () => each((u) => u.fx?.(ctx.fx)));
    document.addEventListener('visibilitychange', () => each((u) => u.visibility?.(!document.hidden)));

    let relayoutT = 0;
    const relayout = () => each((u) => u.layout?.());
    window.addEventListener('resize', () => {
        each((u) => u.resizing?.());
        clearTimeout(relayoutT);
        relayoutT = setTimeout(relayout, 160);
    }, { passive: true });
    document.fonts?.addEventListener?.('loadingdone', () => {
        clearTimeout(relayoutT);
        relayoutT = setTimeout(relayout, 80);
    });

    return {
        scramble: (target, opts) => (scramble ? scramble.play(target, opts) : false),
        glitch: (strength) => name?.glitch(strength),
        refresh: relayout,
        get busy() { return ticker.size; },
    };
}

/* ---------- [data-scramble]: decrypt overlay ------------------------------- */

function setupScramble(env) {
    const { ctx, ticker } = env;
    const hosts = [...document.querySelectorAll('[data-scramble]')];
    if (!hosts.length) return null;
    const S = new Map();

    for (const host of hosts) {
        const src = make('span', 'tx-src');
        while (host.firstChild) src.appendChild(host.firstChild);
        host.appendChild(src);
        if (getComputedStyle(host).position === 'static') host.classList.add('tx-host');
        S.set(host, { src, played: false, waiting: false, inView: false, job: null, cool: 0 });
        if (!ctx.fx) host.classList.add('tx-done');
    }

    const io = new IntersectionObserver((entries) => {
        for (const e of entries) {
            const s = S.get(e.target);
            s.inView = e.isIntersecting;
            if (e.isIntersecting && !s.played && !s.waiting) arm(e.target, s);
        }
    }, { rootMargin: '0px 0px -6% 0px' });
    hosts.forEach((h) => io.observe(h));

    function arm(host, s) {
        s.waiting = true;
        ctx.bootDone
            .then(() => whenRevealed(host, env))
            .then(() => fontsReady())
            .then(() => {
                s.waiting = false;
                if (s.played) return;
                s.played = true;
                if (!ctx.fx || !play(host, { mode: 'decrypt' })) host.classList.add('tx-done');
            });
    }

    // mode 'decrypt': glyphs sweep in over nothing and resolve left -> right.
    // mode 'noise': the visible text breaks into noise and resolves back.
    function play(host, { mode = 'noise', duration } = {}) {
        const s = S.get(host);
        if (!s || s.job || !ctx.fx) return false;
        host.classList.remove('tx-done');
        const layer = make('span', 'tx-noise');
        layer.setAttribute('aria-hidden', 'true');
        host.appendChild(layer);
        const o = layer.getBoundingClientRect();
        const k = scaleOf(host);
        const items = [];
        const frag = document.createDocumentFragment();
        const range = document.createRange();
        const walker = document.createTreeWalker(s.src, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const t = node.data;
            for (let i = 0; i < t.length;) {
                const len = t.codePointAt(i) > 0xffff ? 2 : 1;
                const ch = t.slice(i, i + len);
                if (!SPACE.test(ch)) {
                    range.setStart(node, i);
                    range.setEnd(node, i + len);
                    const r = range.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                        const g = make('span', 'tx-g');
                        const h = (r.height / k).toFixed(2);
                        g.style.cssText = `left:${((r.left - o.left) / k).toFixed(2)}px;top:${((r.top - o.top) / k).toFixed(2)}px;`
                            + `width:${(r.width / k).toFixed(2)}px;height:${h}px;line-height:${h}px`;
                        frag.appendChild(g);
                        items.push({ g, ch, show: 0, res: 0, next: 0, done: false });
                    }
                }
                i += len;
            }
        }
        if (!items.length) {
            layer.remove();
            host.classList.add('tx-done');
            return false;
        }
        layer.appendChild(frag);

        const N = items.length;
        const D = duration || Math.round(clamp(420 + N * 26, 520, 900));
        items.forEach((it, i) => {
            const f = N > 1 ? i / (N - 1) : 0;
            if (mode === 'decrypt') {
                it.show = f * D * 0.2 + Math.random() * 30;
                it.res = D * 0.3 + f * D * 0.56 + Math.random() * D * 0.12;
            } else {
                it.show = Math.random() * D * 0.24;
                it.res = D * 0.36 + f * D * 0.5 + Math.random() * D * 0.12;
                it.g.textContent = it.ch;
                it.g.className = 'tx-g is-res';
            }
            it.res = Math.min(it.res, D);
            it.show = Math.min(it.show, it.res);
        });

        const t0 = performance.now();
        const job = { layer, timer: 0, step: null };
        job.step = (now) => {
            const t = now - t0;
            let left = 0;
            for (const it of items) {
                if (it.done) continue;
                if (t >= it.res) {
                    it.done = true;
                    it.g.textContent = it.ch;
                    it.g.className = 'tx-g is-res';
                    continue;
                }
                left++;
                if (t >= it.show && now >= it.next) {
                    it.g.textContent = glyph();
                    it.g.className = Math.random() < 0.28 ? 'tx-g is-noise is-dim' : 'tx-g is-noise';
                    it.next = now + 42 + rnd(58);
                }
            }
            if (left) return true;
            job.timer = setTimeout(() => finish(host), 340); // let the last "lock-in" colour settle
            return false;
        };
        s.job = job;
        ticker.add(job.step);
        return true;
    }

    function finish(host) {
        const s = S.get(host);
        const job = s && s.job;
        if (!job) return;
        ticker.remove(job.step);
        clearTimeout(job.timer);
        job.layer.remove();
        s.job = null;
        s.cool = performance.now();
        host.classList.add('tx-done');
    }

    // hover / keyboard-focus re-scramble (debounced, with a cooldown)
    for (const host of hosts) {
        if (host.dataset.scramble !== 'hover') continue;
        let t = 0;
        const go = () => {
            const s = S.get(host);
            if (!ctx.fx || !s.played || s.job || performance.now() - s.cool < 300) return;
            play(host, { mode: 'noise', duration: 560 });
        };
        host.addEventListener('pointerenter', (e) => {
            if (e.pointerType === 'touch') return;
            clearTimeout(t);
            t = setTimeout(go, 60);
        });
        host.addEventListener('pointerleave', () => clearTimeout(t));
        host.addEventListener('focus', () => { if (host.matches(':focus-visible')) go(); });
    }

    return {
        play: (target, opts) => (S.has(target) ? play(target, opts) : false),
        snap() {
            for (const h of hosts) {
                finish(h);
                h.classList.add('tx-done');
            }
        },
        fx(on) {
            if (!on) { this.snap(); return; }
            for (const [h, s] of S) {
                if (s.played) continue;
                if (s.inView) s.played = true;      // already showing its final text
                else h.classList.remove('tx-done'); // decrypts when it scrolls in
            }
        },
        alert() {
            if (!ctx.fx) return;
            let n = 0;
            for (const [h, s] of S) {
                if (!s.inView || !s.played || s.job) continue;
                setTimeout(() => play(h, { mode: 'noise', duration: 640 }), n++ * 70);
            }
        },
        resizing() { for (const h of hosts) finish(h); },
        settleIn(el) {
            for (const [h, s] of S) {
                if (h !== el && !el.contains(h)) continue;
                finish(h);
                s.played = true;
                h.classList.add('tx-done');
            }
        },
    };
}

/* ---------- [data-split]: the hero name ------------------------------------ */

function setupName({ ctx, ticker }) {
    const h1 = document.querySelector('[data-split]');
    if (!h1) return null;
    const text = (h1.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;

    const vis = make('span', 'hn');
    vis.setAttribute('aria-hidden', 'true');
    const chars = [];
    const words = [];
    text.split(' ').forEach((w, wi) => {
        if (wi) vis.appendChild(document.createTextNode(' '));
        const word = make('span', 'word');
        for (const c of w) {
            const ch = make('span', 'char', c);
            ch.dataset.c = c;
            ch.style.setProperty('--i', String(chars.length));
            word.appendChild(ch);
            chars.push(ch);
        }
        vis.appendChild(word);
        words.push(word);
    });
    h1.replaceChildren(make('span', 'sr-only tx-sr', text), vis);
    h1.classList.add('tx-split');

    const breathable = () => ctx.fx && ctx.finePointer;
    h1.classList.toggle('tx-breathe', breathable());

    let introDone = false;
    let anims = [];
    let flicker = null;
    let visible = true;

    function setNoise(c, g) {
        if (g == null) {
            if (c.classList.contains('is-noise')) {
                c.classList.remove('is-noise');
                c.removeAttribute('data-g');
            }
            return;
        }
        c.dataset.g = g;
        c.classList.add('is-noise');
    }

    // Lock the line structure the stylesheet's own type produces (one line, or
    // one word per line), so weight/width breathing can never re-wrap the name.
    // Shrink the name if a single word would overflow its column.
    function layout() {
        vis.classList.remove('tx-1l', 'tx-2l');
        vis.style.removeProperty('--fit');
        const breathe = h1.classList.contains('tx-breathe');
        h1.classList.remove('tx-breathe');
        const tops = words.map((w) => w.offsetTop);
        const cs = getComputedStyle(h1);
        const avail = h1.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const widest = Math.max(...words.map((w) => w.offsetWidth));
        h1.classList.toggle('tx-breathe', breathe);
        if (words.length > 1) {
            const rows = new Set(tops).size;
            if (rows === 1) vis.classList.add('tx-1l');
            else if (rows === words.length) vis.classList.add('tx-2l');
        }
        if (avail > 0 && widest > avail + 1) vis.style.setProperty('--fit', (avail / widest).toFixed(4));
    }

    /* proximity breathing: weight/width/glow follow pointer distance */
    let centers = [];
    let zone = null;
    let radius = 240;
    const cur = new Float32Array(chars.length);
    const shown = new Float32Array(chars.length);
    let proxTask = null;
    let lastT = 0;
    const proxOn = () => introDone && ctx.fx && ctx.finePointer && h1.classList.contains('tx-breathe');

    function measure() {
        if (!introDone) return;
        const sy = window.scrollY;
        centers = chars.map((c) => {
            const r = c.getBoundingClientRect();
            return [r.left + r.width / 2, r.top + r.height / 2 + sy];
        });
        const r = vis.getBoundingClientRect();
        zone = { l: r.left - 400, r: r.right + 400, t: r.top + sy - 400, b: r.bottom + sy + 400 };
        radius = clamp((parseFloat(getComputedStyle(h1).fontSize) || 96) * 2, 150, 380);
    }

    function proxStep(now) {
        const dt = lastT ? Math.min(64, now - lastT) : 16.7;
        lastT = now;
        const p = ctx.pointer;
        const px = p.x;
        const py = p.y + ctx.scroll.y;
        const near = proxOn() && p.inside && p.type !== 'touch' && zone
            && px > zone.l && px < zone.r && py > zone.t && py < zone.b;
        const a = 1 - Math.exp(-dt / 95);
        let moving = false;
        for (let i = 0; i < chars.length; i++) {
            let target = 0;
            if (near) {
                const dx = centers[i][0] - px;
                const dy = (centers[i][1] - py) * 1.15;
                const d = Math.sqrt(dx * dx + dy * dy);
                if (d < radius) target = smoothstep(1 - d / radius);
            }
            let v = cur[i] + (target - cur[i]) * a;
            if (Math.abs(target - v) < 0.002) v = target;
            else moving = true;
            cur[i] = v;
            if (Math.abs(v - shown[i]) > 0.004 || (v === target && v !== shown[i])) {
                shown[i] = v;
                chars[i].style.setProperty('--p', v.toFixed(3));
            }
        }
        if (moving) return true;
        proxTask = null;
        lastT = 0;
        return false;
    }

    function kick() {
        if (proxTask || !centers.length) return;
        proxTask = ticker.add(proxStep);
    }

    function maybeKick() {
        if (!proxOn() || !zone) return;
        const p = ctx.pointer;
        const py = p.y + ctx.scroll.y;
        if ((p.x > zone.l && p.x < zone.r && py > zone.t && py < zone.b) || cur.some((v) => v > 0)) kick();
    }

    function resetP() {
        if (proxTask) { ticker.remove(proxTask); proxTask = null; }
        lastT = 0;
        cur.fill(0);
        shown.fill(0);
        chars.forEach((c) => c.style.removeProperty('--p'));
    }

    window.addEventListener('pointermove', maybeKick, { passive: true });
    let scrollT = 0;
    window.addEventListener('scroll', () => {
        maybeKick();
        clearTimeout(scrollT);
        scrollT = setTimeout(() => { if (visible && proxOn()) measure(); }, 200);
    }, { passive: true });
    document.addEventListener('mouseout', (e) => { if (!e.relatedTarget && proxOn()) kick(); });

    /* glitch: RGB split + jittered slices on a few letters */
    let gTimer = 0;
    let gEnd = 0;
    let gChars = [];

    function endGlitch() {
        clearTimeout(gEnd);
        h1.classList.remove('tx-glitch');
        gChars.forEach((c) => { c.classList.remove('tx-jit'); setNoise(c, null); });
        gChars = [];
    }

    function glitch(strength) {
        if (!ctx.fx || !introDone) return;
        const k = strength || (ctx.alert ? 2.2 : 1);
        if (gChars.length) { endGlitch(); void h1.offsetWidth; } // restart the CSS animations
        const dur = k > 1.5 ? 340 : 230;
        const pool = chars.slice();
        const count = Math.min(pool.length, (k > 1.5 ? 4 : 2) + rnd(2));
        while (gChars.length < count) gChars.push(pool.splice(rnd(pool.length), 1)[0]);
        h1.style.setProperty('--gk', String(k));
        h1.style.setProperty('--gdur', `${dur}ms`);
        gChars.forEach((c, i) => {
            c.classList.add('tx-jit');
            if (k > 1.5 && i < 2) setNoise(c, glyph());
        });
        h1.classList.add('tx-glitch');
        gEnd = setTimeout(endGlitch, dur + 20);
    }

    function scheduleGlitch(delay) {
        clearTimeout(gTimer);
        if (!ctx.fx || !introDone || document.hidden) return;
        const [lo, hi] = ctx.alert ? [1100, 2800] : ctx.lowPower ? [9000, 15000] : [6000, 11000];
        gTimer = setTimeout(() => {
            if (visible && !document.hidden && ctx.fx) glitch();
            scheduleGlitch();
        }, delay ?? lo + Math.random() * (hi - lo));
    }

    new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(h1);

    /* intro: letters rise out of the dark, flickering through glyphs */
    function playIntro() {
        h1.classList.add('tx-in');
        const base = 40;
        anims = chars.map((c, i) => c.animate([
            { opacity: 0, transform: 'perspective(900px) translate3d(0, .6em, 0) rotateX(-85deg) scale(.9)', filter: 'blur(16px)' },
            { opacity: 1, offset: 0.38 },
            { opacity: 1, transform: 'perspective(900px) translate3d(0, 0, 0) rotateX(0deg) scale(1)', filter: 'blur(0px)' },
        ], { duration: 1050, delay: base + i * 35, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' }));
        const plan = chars.map((c, i) => ({ c, d: base + i * 35 + 30, n: 2 + rnd(3), k: -1 }));
        const t0 = performance.now();
        flicker = (now) => {
            const t = now - t0;
            let live = false;
            for (const f of plan) {
                if (f.k === Infinity) continue;
                const local = t - f.d;
                if (local < 0) { live = true; continue; }
                const k = Math.floor(local / 66);
                if (k >= f.n) { setNoise(f.c, null); f.k = Infinity; continue; }
                live = true;
                if (k !== f.k) { f.k = k; setNoise(f.c, glyph()); }
            }
            if (!live) flicker = null;
            return live;
        };
        ticker.add(flicker);
        Promise.all(anims.map((a) => a.finished)).then(finishIntro, () => {});
    }

    function finishIntro() {
        if (flicker) { ticker.remove(flicker); flicker = null; }
        anims.forEach((a) => a.cancel());
        anims = [];
        chars.forEach((c) => setNoise(c, null));
        h1.classList.add('tx-in');
        if (introDone) return;
        introDone = true;
        measure();
        scheduleGlitch(1300 + Math.random() * 700);
    }

    (async () => {
        await ctx.bootDone;
        await fontsReady();
        layout();
        if (!ctx.fx || introDone) { finishIntro(); return; }
        playIntro();
    })().catch((err) => {
        console.error('[okj] text: name intro failed', err);
        finishIntro();
    });

    return {
        glitch,
        snap() {
            finishIntro();
            endGlitch();
            clearTimeout(gTimer);
            resetP();
        },
        fx(on) {
            if (!on) {
                this.snap();
                h1.classList.remove('tx-breathe');
                return;
            }
            h1.classList.toggle('tx-breathe', breathable());
            measure();
            scheduleGlitch();
        },
        alert(on) {
            if (!ctx.fx || !introDone) return;
            glitch(on ? 2.1 : 1.3);
            scheduleGlitch();
        },
        visibility(v) {
            if (v) scheduleGlitch();
            else clearTimeout(gTimer);
        },
        layout() {
            layout();
            measure();
        },
    };
}

/* ---------- [data-rotate]: role rotator ------------------------------------ */

function setupRotator(env) {
    const { ctx, ticker } = env;
    const host = document.querySelector('[data-rotate]');
    if (!host) return null;
    const phrases = host.dataset.rotate.split('|').map((s) => s.trim()).filter(Boolean);
    const initial = host.textContent.replace(/\s+/g, ' ').trim();
    if (initial && !phrases.includes(initial)) phrases.unshift(initial);
    if (!phrases.length) return null;
    let idx = Math.max(0, phrases.indexOf(initial));

    const box = make('span', 'rot');
    box.setAttribute('aria-hidden', 'true');
    const txt = make('span', 'rot-text', phrases[idx]);
    box.append(txt, make('span', 'rot-caret'));
    host.replaceChildren(make('span', 'sr-only', phrases.join(', ')), box);
    host.classList.add('rot-ready');

    const HOLD = 2000;
    let widths = [];
    let started = false;
    let inView = true;
    let job = null;
    let hold = 0;
    let plain = true;
    const pool = [];

    const setW = (w) => box.style.setProperty('--rot-w', `${w.toFixed(2)}px`);

    function measure() {
        // one forced layout for all phrases, not one per phrase
        const ms = phrases.map((p) => make('span', 'rot-measure', p));
        box.append(...ms);
        widths = ms.map((m) => m.offsetWidth + 1);
        ms.forEach((m) => m.remove());
    }

    // If the longest phrase would wrap the line but the shortest would not,
    // give the rotator its own line so cycling never changes the layout.
    function guardLine() {
        host.classList.remove('rot-own-line');
        if (widths.length < 2) return;
        const keep = box.style.getPropertyValue('--rot-w');
        setW(Math.max(...widths));
        const a = box.offsetTop;
        setW(Math.min(...widths));
        const b = box.offsetTop;
        if (a !== b) host.classList.add('rot-own-line');
        if (keep) box.style.setProperty('--rot-w', keep);
    }

    function render(cells) {
        if (plain) { txt.textContent = ''; plain = false; }
        const n = cells.length >> 1;
        for (let i = 0; i < n; i++) {
            let s = pool[i];
            if (!s) s = pool[i] = document.createElement('span');
            if (s.parentNode !== txt) txt.appendChild(s);
            const ch = cells[i * 2];
            const cls = cells[i * 2 + 1] ? 'rn' : '';
            if (s.textContent !== ch) s.textContent = ch;
            if (s.className !== cls) s.className = cls;
        }
        for (let i = n; i < pool.length; i++) if (pool[i].parentNode) pool[i].remove();
    }

    const canRun = () => started && ctx.fx && inView && !document.hidden && phrases.length > 1;

    function schedule() {
        clearTimeout(hold);
        if (canRun()) hold = setTimeout(() => { if (canRun() && !job) go((idx + 1) % phrases.length); }, HOLD);
    }

    function settle(i) {
        if (job) { ticker.remove(job.step); job = null; }
        idx = i;
        txt.textContent = phrases[i];
        plain = true;
        if (widths.length) setW(widths[i]);
        box.classList.remove('is-typing');
        schedule();
    }

    // old phrase -> glyph noise (length morphs) -> new phrase resolving L->R,
    // while the visible width (clip + caret) eases between the two widths
    function go(next, intro = false) {
        const A = intro ? '' : phrases[idx];
        const B = phrases[next];
        const wA = intro ? 0 : widths[idx];
        const wB = widths[next];
        const la = A.length;
        const lb = B.length;
        const T = intro ? 820 : 980;
        const resStart = intro ? 240 : 470;
        const resSpan = intro ? 460 : 400;
        const outAt = Array.from({ length: la }, () => 30 + Math.random() * 320);
        const resAt = Array.from({ length: lb }, (_, j) => resStart + (lb > 1 ? j / (lb - 1) : 0) * resSpan + Math.random() * 80);
        const noise = [];
        const swap = [];
        const t0 = performance.now();
        box.classList.add('is-typing');
        job = { next, step: null };
        job.step = (now) => {
            const t = now - t0;
            setW(lerp(wA, wB, easeInOut(clamp((t - (intro ? 0 : 110)) / (intro ? 700 : 660)))));
            const len = Math.max(1, Math.round(lerp(la, lb, clamp((t - (intro ? 0 : 140)) / (intro ? 520 : 540)))));
            const cells = [];
            for (let j = 0; j < len; j++) {
                if (j < lb && t >= resAt[j]) cells.push(B[j], 0);
                else if (j < la && t < outAt[j]) cells.push(A[j], 0);
                else {
                    if (noise[j] === undefined || now >= swap[j]) {
                        noise[j] = j < lb && B[j] === ' ' && t > resStart - 120 ? ' ' : glyph(false);
                        swap[j] = now + 46 + rnd(54);
                    }
                    cells.push(noise[j], 1);
                }
            }
            render(cells);
            if (t < T) return true;
            job = null;
            settle(next);
            return false;
        };
        ticker.add(job.step);
    }

    measure();
    setW(ctx.fx ? 0 : widths[idx]);

    new IntersectionObserver(([e]) => {
        inView = e.isIntersecting;
        if (inView) schedule();
        else {
            clearTimeout(hold);
            if (job) settle(job.next);
        }
    }).observe(host);

    (async () => {
        await ctx.bootDone;
        await whenRevealed(host, env);
        await fontsReady();
        measure();
        guardLine();
        started = true;
        if (!ctx.fx) { settle(idx); return; }
        go(idx, true);
    })().catch((err) => {
        console.error('[okj] text: rotator failed', err);
        started = true;
        settle(idx);
    });

    return {
        snap() {
            clearTimeout(hold);
            if (job) settle(job.next);
            else if (widths.length) setW(widths[idx]);
            box.classList.remove('is-typing');
        },
        fx(on) {
            if (!on) this.snap();
            else schedule();
        },
        visibility(v) {
            if (v) schedule();
            else {
                clearTimeout(hold);
                if (job) settle(job.next);
            }
        },
        layout() {
            measure();
            guardLine();
            if (!job) setW(started || !ctx.fx ? widths[idx] : 0);
        },
    };
}

/* ---------- [data-typewriter]: dossier lines ------------------------------- */

function setupTypewriter(env) {
    const { ctx, ticker } = env;
    const pre = document.querySelector('[data-typewriter]');
    if (!pre) return null;
    const lines = [...pre.querySelectorAll('.line')];
    if (!lines.length) return null;
    if (getComputedStyle(pre).position === 'static') pre.classList.add('tw-host');
    pre.classList.add('tw-armed');
    const caret = make('span', 'tw-caret');
    caret.setAttribute('aria-hidden', 'true');
    pre.appendChild(caret);

    let geo = [];
    let lh = 24;
    let done = false;
    let job = null;
    let last = '';

    function offsetIn(node) {
        let x = 0;
        let y = 0;
        let n = node;
        while (n && n !== pre) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; }
        if (n === pre) return [x, y];
        const a = node.getBoundingClientRect();
        const b = pre.getBoundingClientRect();
        return [a.left - b.left - pre.clientLeft, a.top - b.top - pre.clientTop];
    }

    function measure() {
        lh = parseFloat(getComputedStyle(pre).lineHeight) || 24;
        geo = lines.map((ln) => {
            const [x, y] = offsetIn(ln);
            return { x, y, w: ln.offsetWidth, n: Math.max(1, ln.textContent.length) };
        });
    }

    function place(x, y) {
        const v = `${x.toFixed(1)}|${y.toFixed(1)}|${lh}`;
        if (v === last) return;
        last = v;
        caret.style.setProperty('--tw-x', `${x.toFixed(1)}px`);
        caret.style.setProperty('--tw-y', `${y.toFixed(1)}px`);
        caret.style.setProperty('--tw-h', `${lh}px`);
    }

    function park() {
        if (!geo.length) return;
        const g = done ? geo[geo.length - 1] : geo[0];
        place(done ? g.x + g.w : g.x, g.y);
    }

    function finish() {
        if (job) { ticker.remove(job); job = null; }
        done = true;
        lines.forEach((ln) => { ln.style.clipPath = ''; });
        pre.classList.remove('tw-typing');
        pre.classList.add('tw-done');
        measure();
        park();
    }

    // each line is revealed one character per step (clip-path inset), the
    // caret riding its edge; ~1.7s for the whole file
    function run() {
        if (done || job) return;
        measure();
        const total = geo.reduce((a, g) => a + g.n, 0);
        const per = clamp(1650 / total, 5, 26);
        const gap = 55;
        let at = 0;
        const plan = geo.map((g) => {
            const p = { start: at, dur: g.n * per };
            at += p.dur + gap;
            return p;
        });
        const end = at - gap + 30;
        const shownK = lines.map(() => -1);
        pre.classList.add('tw-typing');
        const t0 = performance.now();
        job = (now) => {
            const t = now - t0;
            let ci = 0;
            let cf = 0;
            for (let i = 0; i < lines.length; i++) {
                const p = plan[i];
                if (t < p.start) break;
                const n = geo[i].n;
                const k = Math.min(n, Math.floor(((t - p.start) / p.dur) * n) + 1);
                if (k !== shownK[i]) {
                    shownK[i] = k;
                    lines[i].style.clipPath = k >= n ? 'none' : `inset(-.35em ${(100 - (k / n) * 100).toFixed(3)}% -.35em -.2em)`;
                }
                ci = i;
                cf = k / n;
            }
            const g = geo[ci];
            place(g.x + g.w * cf, g.y);
            if (t < end) return true;
            job = null;
            finish();
            return false;
        };
        ticker.add(job);
    }

    measure();
    if (!ctx.fx) finish();
    else park();

    const io = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        ctx.bootDone
            .then(() => whenRevealed(pre, env))
            .then(() => fontsReady())
            .then(() => {
                if (done) return;
                if (!ctx.fx) { finish(); return; }
                measure();
                park();
                setTimeout(() => {
                    if (done) return;
                    if (ctx.fx) run();
                    else finish();
                }, 240);
            });
    }, { rootMargin: '0px 0px -8% 0px' });
    io.observe(pre);

    return {
        snap: () => finish(),
        settleIn(el) { if (el.contains(pre)) finish(); },
        fx(on) { if (!on && !done) finish(); },
        layout() {
            measure();
            if (!job) park();
        },
    };
}
