/* ==========================================================================
   js/fx/boot.js — the first two seconds.

   A terminal boot log types itself out in fast bursts (timestamps are live
   performance.now() deltas), "ACCESS GRANTED" glitches in with an RGB split,
   then the screen powers off like an old CRT: it squashes to a bright
   scanline, the line shrinks to a point, the point flashes — and the page is
   there. The hero intro keys off ctx.finishBoot(), called the moment the
   collapse starts revealing the page.

   - Runs only when the inline head script set html[data-boot] (first visit
     this session, motion allowed, no ?noboot). Otherwise it does nothing.
   - Any key / pointer / wheel / touch jumps straight to the exit.
   - The exit is compositor-only (WAAPI transform + opacity), so it stays
     smooth while every other module spins up on the main thread.
   - Removes html[data-boot] (which also unlocks scrolling) once the exit has
     finished; css/fx/boot.css has pure-CSS failsafes for when this file dies.

   Returns { replay(), skip() } (ctx.modules.boot): replay() runs the whole
   sequence again (e.g. a terminal `reboot` command); no-op while fx is off.
   ========================================================================== */

// `at` = ms into the sequence. Statuses line up on a 36-column dot leader.
const LINES = [
    { at: 0, title: [['okjoker.win', 'boot-hl'], [' // ', 'boot-dim'], ['signal-noise', ''], [' v2026.12', 'boot-ver']] },
    { at: 112, msg: 'mounting /dev/aurora', st: 'ok' },
    { at: 241, msg: 'linking sensors (6)', st: 'ok' },
    { at: 377, msg: 'loading yara-l rules', st: 'loaded', count: 10 },
    { at: 509, msg: 'opening soar playbooks', st: 'ok' },
    { at: 640, msg: 'tls 1.3 handshake', st: 'ok' },
];
const COL = 36;            // message + leader width
const TYPE = 0.42;         // chars per ms: ~7 per 60Hz frame, so text lands in bursts
const DOTS = 0.62;         // leader dots per ms
const TICK = 7;            // ms per step of the "10 loaded" counter
const GRANT_AT = 790;      // > ACCESS GRANTED
const EXIT_AT = 1235;      // CRT power-off starts
const EXIT_MS = 620;
const SKIP_EXIT_MS = 520;
const SKIP_EVENTS = ['keydown', 'pointerdown', 'wheel', 'touchstart'];

// Per-line timing, relative to the line's own start.
for (const L of LINES) {
    if (L.title) {
        L.text = L.title.map(([s]) => s).join('');
        L.end = L.at + L.text.length / TYPE;
    } else {
        L.dots = ` ${'.'.repeat(Math.max(3, COL - L.msg.length - 2))} `;
        L.dotsAt = L.msg.length / TYPE + 6;
        L.stAt = L.dotsAt + L.dots.length / DOTS + 12;
        L.end = L.at + L.stAt + (L.count ? (L.count - 1) * TICK : 0);
    }
}

// Progress bar checkpoints: one surge per finished line, full on ACCESS GRANTED.
const KEYS = [[0, 0], ...LINES.map((L, i) => [L.end, (i + 1) / (LINES.length + 1)]), [GRANT_AT, 1]];

function progressAt(t) {
    for (let i = 1; i < KEYS.length; i++) {
        const [t1, p1] = KEYS[i];
        if (t < t1) {
            const [t0, p0] = KEYS[i - 1];
            const f = Math.max(0, (t - t0) / (t1 - t0));
            return p0 + (p1 - p0) * (1 - (1 - f) ** 3);
        }
    }
    return 1;
}

// CRT power-off. All four run for the same duration, so offsets keep them in sync.
const SCREEN_OFF = [   // squash to a scanline (accelerating), then hand over to the beam
    { offset: 0, transform: 'scale(1, 1)', opacity: 1, easing: 'cubic-bezier(.7, 0, .84, .4)' },
    { offset: 0.4, transform: 'scale(1.05, 0.004)', opacity: 1 },
    { offset: 0.44, transform: 'scale(1.05, 0.004)', opacity: 0 },
    { offset: 1, transform: 'scale(1.05, 0.004)', opacity: 0 },
];
const FLASH_OFF = [    // the picture burns brighter as it thins (late, so only the sliver goes white-hot)
    { offset: 0, opacity: 0 },
    { offset: 0.2, opacity: 0, easing: 'cubic-bezier(.5, 0, .9, .5)' },
    { offset: 0.4, opacity: 1 },
    { offset: 1, opacity: 1 },
];
const BEAM_OFF = [     // glowing line shrinks to a point
    { offset: 0, opacity: 0, transform: 'scaleX(1.05)' },
    { offset: 0.36, opacity: 0, transform: 'scaleX(1.05)' },
    { offset: 0.41, opacity: 1, transform: 'scaleX(1.05)', easing: 'cubic-bezier(.55, 0, .85, .3)' },
    { offset: 0.7, opacity: 1, transform: 'scaleX(0.003)' },
    { offset: 0.74, opacity: 0, transform: 'scaleX(0.003)' },
    { offset: 1, opacity: 0, transform: 'scaleX(0.003)' },
];
const DOT_OFF = [      // the point flares and fades
    { offset: 0, opacity: 0, transform: 'scale(0.2)' },
    { offset: 0.66, opacity: 0, transform: 'scale(0.2)', easing: 'cubic-bezier(.2, .8, .3, 1)' },
    { offset: 0.73, opacity: 1, transform: 'scale(1)', easing: 'cubic-bezier(.2, .7, .3, 1)' },
    { offset: 1, opacity: 0, transform: 'scale(3)' },
];

function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
}

export default function init(ctx) {
    const root = document.documentElement;
    const host = document.getElementById('boot');

    let phase = 'idle';        // idle | run | exit | done
    let ui = null;             // DOM built for the current run
    let rows = [];             // per-line render state
    let raf = 0;
    let t0 = -1;               // rAF time of the first frame
    let stamp0 = 0;            // performance.now() when line 0 printed
    let speed = 1;
    let firstRun = true;
    let lastP = -1;
    let lastHex = 0;
    let anims = [];
    let timers = [];

    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    const onSkip = () => exit(true);
    const bind = () => SKIP_EVENTS.forEach((type) => window.addEventListener(type, onSkip, { capture: true, passive: true }));
    const unbind = () => SKIP_EVENTS.forEach((type) => window.removeEventListener(type, onSkip, { capture: true }));

    // fx switched off mid-boot: drop the overlay instantly, no animation.
    ctx.on('fx', ({ on }) => { if (!on && (phase === 'run' || phase === 'exit')) done(); });

    /* ---------- DOM ---------- */

    function build() {
        const inner = host.querySelector('.boot-inner') || h('div', 'boot-inner');
        const log = inner.querySelector('.boot-log') || inner.appendChild(h('pre', 'boot-log'));
        log.textContent = '';

        const hud = h('div', 'boot-hud');
        const corner = (pos, ...kids) => {
            const c = h('div', `boot-c ${pos}`);
            const label = h('span');
            label.append(...kids);
            c.append(label);
            hud.append(c);
        };
        const clock = h('span', 'boot-live', 't+0.000s');
        const hex = h('span', 'boot-live', '0x000000');
        corner('tl', h('i', 'boot-led'), 'okjoker.win');
        corner('tr', 'tty0 \u2014 secure boot');
        corner('bl', clock);
        corner('br', 'sig ', hex);

        const gt = h('span', 'boot-gt', 'ACCESS GRANTED');
        gt.dataset.text = 'ACCESS GRANTED';
        const granted = h('div', 'boot-granted');
        granted.append(h('span', 'boot-prompt', '>'), ' ', gt);

        const meter = h('div', 'boot-meter');
        const label = h('span', 'boot-meter-label', 'boot');
        const bar = h('span', 'boot-bar');
        bar.append(h('span', 'boot-bar-fill'), h('span', 'boot-bar-head'));
        const pct = h('span', 'boot-pct', '000%');
        meter.append(label, bar, pct);

        inner.append(granted, meter);

        const screen = h('div', 'boot-screen');
        const flash = h('div', 'boot-flash');
        screen.append(h('div', 'boot-roll'), hud, inner, flash);
        const beam = h('div', 'boot-beam');
        const dot = h('div', 'boot-dot');

        // Same paint as the CSS-only first frame, now on an element we can squash.
        host.replaceChildren(screen, beam, dot);
        host.classList.add('is-live');
        host.classList.toggle('is-lite', !!ctx.lowPower);

        return { inner, log, granted, meter, label, pct, clock, hex, screen, flash, beam, dot, caret: h('span', 'boot-caret is-busy') };
    }

    function teardown() {
        if (!ui) return;
        ui.granted.remove();
        ui.meter.remove();
        ui.log.textContent = '';
        host.replaceChildren(ui.inner);   // back to the pristine markup (for replay)
        host.classList.remove('is-live', 'is-lite', 'is-granted', 'is-exiting');
        ui = null;
    }

    /* ---------- rendering ---------- */

    function renderLine(i, t) {
        const L = LINES[i];
        const S = rows[i];
        const lt = t - L.at;

        if (!S.row) {
            const now = performance.now();
            if (i === 0) stamp0 = now;
            const row = h('span', 'boot-row');
            row.append(h('span', 'boot-ts', `[${((now - stamp0) / 1000).toFixed(3)}]`), ' ');
            if (L.title) {
                S.segs = L.title.map(([, cls]) => row.appendChild(h('span', cls || null)));
            } else {
                S.msg = row.appendChild(h('span', 'boot-msg'));
                S.dots = row.appendChild(h('span', 'boot-dots'));
            }
            row.append(ui.caret);
            ui.log.append(row);
            S.row = row;
        }

        if (L.title) {
            const n = Math.min(L.text.length, Math.ceil(lt * TYPE));
            if (n !== S.n) {
                S.n = n;
                let left = n;
                L.title.forEach(([text], k) => {
                    S.segs[k].textContent = text.slice(0, Math.max(0, left));
                    left -= text.length;
                });
            }
            return;
        }

        const n = Math.min(L.msg.length, Math.ceil(lt * TYPE));
        if (n !== S.n) { S.n = n; S.msg.textContent = L.msg.slice(0, n); }

        const nd = lt < L.dotsAt ? 0 : Math.min(L.dots.length, Math.ceil((lt - L.dotsAt) * DOTS));
        if (nd !== S.nd) { S.nd = nd; S.dots.textContent = L.dots.slice(0, nd); }

        if (lt >= L.stAt) {
            const text = L.count ? `${Math.min(L.count, 1 + Math.floor((lt - L.stAt) / TICK))} ${L.st}` : L.st;
            if (!S.st) {
                S.st = h('span', 'boot-st');
                S.row.insertBefore(S.st, ui.caret.parentNode === S.row ? ui.caret : null);
            }
            if (text !== S.stText) { S.stText = text; S.st.textContent = text; }
        }
    }

    function renderChrome(t, now) {
        const p = progressAt(t);
        if (p !== lastP) {
            lastP = p;
            ui.meter.style.setProperty('--boot-p', p.toFixed(4));
            ui.pct.textContent = `${String(Math.round(p * 100)).padStart(3, '0')}%`;
        }
        ui.clock.textContent = `t+${((performance.now() - stamp0) / 1000).toFixed(3)}s`;
        if (now - lastHex > 45) {
            lastHex = now;
            ui.hex.textContent = `0x${((Math.random() * 0xffffff) | 0).toString(16).padStart(6, '0')}`;
        }
    }

    function grant() {
        host.classList.add('is-granted');
        ui.caret.classList.remove('is-busy');
        ui.granted.append(ui.caret);
        ui.label.textContent = 'ready';
    }

    // If the overlay sat blank for a while (slow network, background tab),
    // play faster so the visitor never waits twice.
    function pace(now) {
        let painted = 0;
        try {
            const fp = performance.getEntriesByType('paint').find((e) => e.name === 'first-paint');
            if (fp) painted = fp.startTime;
        } catch (e) { /* no paint timing */ }
        const waited = now - painted;
        return waited > 700 ? Math.min(2, 1 + (waited - 700) / 1400) : 1;
    }

    function frame(now) {
        raf = 0;
        if (phase !== 'run') return;
        if (!root.hasAttribute('data-boot')) { done(); return; }   // main.js failsafe beat us to it
        if (t0 < 0) {
            t0 = now;
            speed = firstRun ? pace(now) : 1;
        }
        const t = (now - t0) * speed;
        for (let i = 0; i < LINES.length && t >= LINES[i].at; i++) renderLine(i, t);
        renderChrome(t, now);
        if (t >= GRANT_AT && !host.classList.contains('is-granted')) grant();
        if (t >= EXIT_AT) { exit(false); return; }
        raf = requestAnimationFrame(frame);
    }

    /* ---------- lifecycle ---------- */

    function abort() {
        phase = 'done';
        ctx.finishBoot();
        root.removeAttribute('data-boot');
    }

    function play() {
        if (phase === 'run' || phase === 'exit') return false;
        // No overlay markup, fx off, or boot.css missing (an unstyled overlay
        // would push the page down): just get out of the way.
        if (!host || !ctx.fx || getComputedStyle(host).position !== 'fixed') {
            abort();
            return false;
        }
        if (document.fonts && document.fonts.load) {
            document.fonts.load('600 48px "IBM Plex Mono"').catch(() => {});
            document.fonts.load('500 16px "IBM Plex Mono"').catch(() => {});
        }
        host.hidden = false;
        ui = build();
        rows = LINES.map(() => ({ row: null, n: -1, nd: -1, st: null, stText: '' }));
        t0 = -1;
        lastP = -1;
        lastHex = 0;
        phase = 'run';
        bind();
        raf = requestAnimationFrame(frame);
        return true;
    }

    function exit(skipped) {
        if (phase !== 'run') return;
        phase = 'exit';
        firstRun = false;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        unbind();
        host.classList.add('is-exiting');

        if (typeof ui.screen.animate !== 'function') { done(); return; }

        const duration = skipped ? SKIP_EXIT_MS : EXIT_MS;
        const opts = { duration, fill: 'forwards' };
        anims = [
            ui.screen.animate(SCREEN_OFF, opts),
            ui.flash.animate(FLASH_OFF, opts),
            ui.beam.animate(BEAM_OFF, opts),
            ui.dot.animate(DOT_OFF, opts),
        ];

        // Let the collapse get onto the compositor first (one committed frame),
        // then release the hero intro; the timeout covers throttled rAF.
        requestAnimationFrame(() => requestAnimationFrame(() => ctx.finishBoot()));
        later(() => ctx.finishBoot(), 120);

        // The dying dot sends a shockwave through the background.
        later(() => {
            if (ctx.fx) ctx.emit('ripple', { x: window.innerWidth / 2, y: window.innerHeight / 2, strength: 1.6 });
        }, duration * 0.7);

        anims[0].finished.then(done, done);
        later(done, duration + 600);
    }

    function done() {
        if (phase !== 'run' && phase !== 'exit') return;
        phase = 'done';
        firstRun = false;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        timers.forEach(clearTimeout);
        timers = [];
        unbind();
        ctx.finishBoot();
        root.removeAttribute('data-boot');
        const running = anims;
        anims = [];
        running.forEach((a) => { try { a.cancel(); } catch (e) { /* already gone */ } });
        teardown();
        host.hidden = true;
    }

    if (ctx.booting) play();

    return {
        replay() {
            if (phase === 'run' || phase === 'exit' || !host || !ctx.fx) return false;
            root.setAttribute('data-boot', 'on');
            return play();
        },
        skip() { exit(true); },
    };
}
