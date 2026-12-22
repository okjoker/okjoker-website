/* ==========================================================================
   hud.js — the heads-up display that makes the page read as a SOC console.

   Two decorative pieces (aria-hidden, inert, pointer-events: none):
     1. a telemetry panel, bottom-left: live/incident status, uptime, packet
        and alert counters (rolling digits), current sector, fps, a packets/sec
        sparkline with detection markers, and a 3-line detection log
     2. viewfinder chrome: L-brackets in the four viewport corners and a
        pointer coordinate readout running up the right gutter

   Only on wide (>= 900px) fine-pointer screens; nothing is built elsewhere.
   Content wins: the full panel only shows when the viewport leaves a free side
   margin beside the content column (~1720px+ with the 1180px column); otherwise
   it collapses to a one-line pill (status + alert count) running up the left
   gutter on the bottom-left bracket's arm, mirroring the pointer readout in the
   right gutter: the gutters are the one place content never goes.
   ?hud=full|pill forces a mode (debugging).

   Timing: one rAF loop runs while the HUD is visible (the fps meter needs
   per-frame deltas). Inside it, text/digits/sparkline update on a 4 Hz tick
   and the pointer readout on a ~15 Hz tick. The loop only writes (text,
   classes, WAAPI transforms) and never reads layout; geometry is cached on
   resize. It stops when fx is off, the tab is hidden, the terminal is open
   or the screen gets too small.

   Reads:    ctx.stats { packets, detections, start }, ctx.pointer, ctx.bootDone
   Listens:  detection, section, alert, terminal, fx, ready
   Emits:    nothing. Touches nothing outside its own <div class="hud">.
   ========================================================================== */

const TICK_MS = 250;        // text, digits, sparkline (4 Hz)
const COORD_MS = 66;        // pointer readout + proximity flags (~15 Hz)
const FPS_MS = 500;         // fps readout
const SAMPLES = 120;        // sparkline history: 120 x 250ms = 30s
const SPARK_W = 198;        // must match the panel's inner width in hud.css
const SPARK_H = 26;
const ENTER_DELAY = 1200;   // after ctx.bootDone, so the HUD doesn't fight the hero intro
const LOG_LINES = 3;
const PANEL_ROOM = 24 + 224 + 24;   // panel left + width + gap the content column must leave free
// the blocks that make up the content column (the full panel must clear all of them)
const CONTENT_SEL = '.hero-copy, .hero-dossier, .section-head, .timeline, .timeline-node, .grid, .footer-inner > *';

const SECTORS = {
    top: ['00', 'whoami'],
    work: ['01', 'work'],
    projects: ['02', 'projects'],
    education: ['03', 'education'],
    contact: ['04', 'contact'],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/* ---------- tiny helpers ---------- */

function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function svg(tag, attrs = {}) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
}

const pad = (n, len) => String(n).padStart(len, '0');

function clock(d = new Date()) {
    return `${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}:${pad(d.getSeconds(), 2)}`;
}

// seconds -> 'HHMMSS' (digits only; the odometer template adds the colons)
function hms(s) {
    return pad(Math.min(99, Math.floor(s / 3600)), 2) + pad(Math.floor(s / 60) % 60, 2) + pad(s % 60, 2);
}

/* ---------- rolling digits ----------
   `template` uses 0 for a digit slot and any other char as a fixed separator,
   e.g. '0,000,000' or '00:00:00'. A changed digit slides up (old out the top,
   new in from below), lower places first, so counting reads as a roll.
   Leading zeros stay in place but dim, like unlit segments on a display. */

function odometer(template) {
    const el = h('span', 'hud-odo');
    const slots = [];
    const seps = [];

    for (const ch of template) {
        if (ch === '0') {
            const slot = h('span', 'hud-odo-slot');
            const reel = h('span', 'hud-odo-reel');
            const a = h('span', null, '0');
            const b = h('span', null, '0');
            reel.append(a, b);
            slot.append(reel);
            el.append(slot);
            slots.push({ slot, reel, a, b, d: 0, lead: false, anim: null });
        } else {
            const sep = h('span', 'hud-odo-sep', ch);
            el.append(sep);
            seps.push({ el: sep, next: slots.length, lead: false });
        }
    }

    function roll(s, d, delay) {
        if (s.anim) {               // still rolling: land it, then roll on from there
            s.anim.cancel();
            s.anim = null;
            s.a.textContent = String(s.d);
        }
        s.d = d;
        if (delay < 0 || typeof s.reel.animate !== 'function') {
            s.a.textContent = String(d);
            return;
        }
        s.b.textContent = String(d);
        const anim = s.reel.animate(
            [{ transform: 'translateY(0)' }, { transform: 'translateY(-50%)' }],
            { duration: 230, delay, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'forwards' },
        );
        s.anim = anim;
        anim.onfinish = () => {
            // swap the digit and drop the fill in the same task: no flash of the old digit
            s.a.textContent = String(d);
            anim.cancel();
            if (s.anim === anim) s.anim = null;
        };
    }

    // digits: a string with exactly one char per slot. animate=false snaps.
    function set(digits, animate = true) {
        const n = slots.length;
        let lead = true;
        for (let i = 0; i < n; i++) {
            const d = digits.charCodeAt(i) - 48;
            if (d !== 0 || i === n - 1) lead = false;
            const s = slots[i];
            if (s.lead !== lead) {
                s.lead = lead;
                s.slot.classList.toggle('is-lead', lead);
            }
            if (d !== s.d) roll(s, d, animate ? (n - 1 - i) * 22 : -1);
        }
        for (const sp of seps) {
            const lead = slots[sp.next] ? slots[sp.next].lead : false;
            if (sp.lead !== lead) {
                sp.lead = lead;
                sp.el.classList.toggle('is-lead', lead);
            }
        }
    }

    return { el, set, size: slots.length };
}

/* ========================================================================== */

export default function init(ctx) {
    const wideMQ = window.matchMedia('(min-width: 900px)');
    const fineMQ = window.matchMedia('(hover: hover) and (pointer: fine)');
    const t0 = performance.now();
    const stats = () => ctx.stats || { packets: 0, detections: 0, start: t0 };
    const enabled = () => wideMQ.matches && fineMQ.matches;

    let ui = null;              // DOM refs, built the first time the HUD is shown
    let entered = false;        // boot finished + entrance delay passed
    let shown = false;          // .is-on applied
    let termOpen = false;
    let raf = 0;
    let showRaf = 0;

    // loop state
    let lastFrame = 0;
    let emaDt = 0;
    let lastTick = 0;
    let lastFps = 0;
    let lastCoord = 0;
    let lastUp = -1;
    let shownPackets = 0;
    let shownAlerts = -1;
    let shownRate = -1;
    let shownFps = -1;
    let ptrX = -1;
    let ptrY = -1;
    let ptrIn = null;
    const flags = { near: false, nearCoords: false };
    const forcedMode = (new URLSearchParams(location.search).get('hud') || '').toLowerCase();
    let mode = '';              // 'full' panel or one-line 'pill', decided from the layout

    // data
    let seenDetections = 0;     // fallback if the network module doesn't bump ctx.stats.detections
    const pending = [];         // log lines waiting for the next tick (newest last)
    let markNext = 0;           // detections since the last sparkline sample
    const linePts = [], areaPts = [];   // live SVG points of the sparkline line / area
    let sparkShown = false, lastMarks = '', haloX = NaN, haloY = NaN, lastFlash = -1e9;
    let sector = 'top';
    let sectorDirty = true;
    let gotSectionEvent = false;
    const samples = [];
    const marks = [];
    const win = [];             // [{ t, p }] packet counts over the last ~1s, for the rate
    let lastSampleT = 0;
    let lastSampleP = 0;
    let scaleMax = 8;

    // geometry cache (refreshed on resize / entrance, never read per frame)
    const geo = { w: window.innerWidth, h: window.innerHeight, panelRight: 0, panelTop: 0, coordsLeft: 0, coordsTop: 0 };

    /* ---------- DOM ---------- */

    function build() {
        const root = h('div', 'hud');
        root.setAttribute('aria-hidden', 'true');
        root.setAttribute('inert', '');

        // viewfinder: corner brackets, each with a --c index for the draw-in stagger
        ['tl', 'tr', 'br', 'bl'].forEach((c, i) => {
            const corner = h('i', `hud-corner hud-corner--${c}`);
            corner.style.setProperty('--c', i);
            root.append(corner);
        });

        // pointer readout
        const coords = h('div', 'hud-coords is-idle');
        const cx = h('span', 'hud-coords-v', '----');
        const cy = h('span', 'hud-coords-v', '----');
        coords.append(h('span', 'hud-coords-k', 'x'), cx, h('span', 'hud-coords-sep', '·'), h('span', 'hud-coords-k', 'y'), cy);
        root.append(coords);

        // compact one-liner for viewports without a free side margin
        const pill = h('div', 'hud-pill');
        const pillStatus = h('span', 'hud-status');
        pillStatus.append(h('i', 'hud-dot'), h('span', 'hud-status-live', 'live'), h('span', 'hud-status-inc', 'incident'));
        const pillAlerts = h('span', 'hud-pill-alerts');
        const pillOdo = odometer('000');
        pillOdo.el.classList.add('hud-v');
        pillAlerts.append(pillOdo.el, h('span', 'hud-k', 'alerts'));
        pill.append(pillStatus, h('span', 'hud-pill-sep', '\u00b7'), pillAlerts);
        root.append(pill);

        // telemetry panel
        const panel = h('div', 'hud-panel');
        let row = 0;
        const stagger = (n) => { n.style.setProperty('--i', row++); return n; };

        const head = stagger(h('div', 'hud-head'));
        const status = h('span', 'hud-status');
        status.append(h('i', 'hud-dot'), h('span', 'hud-status-live', 'live'), h('span', 'hud-status-inc', 'incident'));
        head.append(status, h('span', 'hud-host', 'okjoker.win'));
        panel.append(head);

        const kv = (label, valueEl, extra = '') => {
            const r = stagger(h('div', `hud-row ${extra}`.trim()));
            r.append(h('span', 'hud-k', label), valueEl);
            panel.append(r);
            return r;
        };

        const uptime = odometer('00:00:00');
        const packets = odometer('0,000,000');
        const alerts = odometer('000');
        uptime.el.classList.add('hud-v');
        packets.el.classList.add('hud-v');
        alerts.el.classList.add('hud-v');
        const sectorEl = h('span', 'hud-v hud-sector', '');
        const fpsEl = h('span', 'hud-v hud-fps', '--');

        kv('uptime', uptime.el);
        kv('packets', packets.el);
        const alertsRow = kv('alerts', alerts.el, 'hud-row--alerts');
        kv('sector', sectorEl);
        kv('fps', fpsEl);

        // sparkline: packets/sec over the last 30s, red ticks where detections fired
        const spark = stagger(h('div', 'hud-spark'));
        const sparkHead = h('div', 'hud-spark-head');
        const rateEl = h('span', 'hud-spark-rate', '0');
        const rateWrap = h('span', 'hud-spark-val');
        rateWrap.append(rateEl, h('span', 'hud-spark-unit', '/s'));
        sparkHead.append(h('span', 'hud-k', 'pkt/s · 30s'), rateWrap);
        const chart = svg('svg', {
            class: 'hud-spark-svg', width: SPARK_W, height: SPARK_H,
            viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, 'aria-hidden': 'true', focusable: 'false',
        });
        const defs = svg('defs');
        const grad = svg('linearGradient', { id: 'hud-spark-fill', x1: '0', y1: '0', x2: '0', y2: '1' });
        grad.append(svg('stop', { offset: '0', class: 'hud-stop-a' }), svg('stop', { offset: '1', class: 'hud-stop-b' }));
        defs.append(grad);
        const grid = svg('path', {
            class: 'hud-spark-grid',
            d: `M0 ${SPARK_H / 2}H${SPARK_W}M0 ${SPARK_H - 0.5}H${SPARK_W}`,
        });
        const markPath = svg('path', { class: 'hud-spark-marks', d: '' });
        const area = svg('polygon', { class: 'hud-spark-area', fill: 'url(#hud-spark-fill)', visibility: 'hidden' });
        const line = svg('polyline', { class: 'hud-spark-line', visibility: 'hidden' });
        const dot = svg('circle', { class: 'hud-spark-dot', r: '1.75', cx: '-20', cy: '0' });
        chart.append(defs, grid, markPath, area, line, dot);
        // Preallocated points, moved in place each tick (no string building).
        for (let i = 0; i < SAMPLES; i++) linePts.push(line.points.appendItem(chart.createSVGPoint()));
        for (let i = 0; i < SAMPLES + 2; i++) areaPts.push(area.points.appendItem(chart.createSVGPoint()));
        // The head's pulse is an HTML element (SVG animations can't run on the compositor):
        // moved with `translate` on the 4 Hz tick, pulsing with transform/opacity in CSS.
        const halo = h('i', 'hud-spark-halo');
        halo.hidden = true;
        const plot = h('div', 'hud-spark-plot');
        plot.append(chart, halo);
        spark.append(sparkHead, plot);
        panel.append(spark);

        // detection log, newest first
        const logWrap = stagger(h('div', 'hud-logwrap'));
        const log = h('ol', 'hud-log');
        const idle = h('li', 'hud-log-line hud-log-line--idle');
        idle.append(h('span', 'hud-log-t', '--:--:--'), h('i', 'hud-log-mark'), h('span', 'hud-log-r', 'listening'));
        log.append(idle);
        logWrap.append(log);
        panel.append(logWrap);

        root.append(panel);
        document.body.append(root);

        ui = {
            root, panel, coords, cx, cy, uptime, packets, alerts, alertsRow, sectorEl, fpsEl,
            rateEl, line, area, markPath, halo, dot, log, idle, pill, pillOdo, flashFlip: false,
        };

        // seed the counters at zero so the first tick rolls them up
        uptime.set('000000', false);
        packets.set('0000000', false);
        alerts.set('000', false);
        pillOdo.set('000', false);
        drawSpark();
    }

    /* ---------- show / hide ---------- */

    function shouldShow() {
        return entered && enabled() && ctx.fx;
    }

    function sync() {
        const show = shouldShow();
        if (show && !ui) build();

        if (ui) {
            if (show && !shown) {
                shown = true;
                applyMode();
                // two frames so the element is displayed in its "off" state first,
                // then the transitions to .is-on actually play (also after fx off -> on)
                cancelAnimationFrame(showRaf);
                showRaf = requestAnimationFrame(() => {
                    showRaf = requestAnimationFrame(() => {
                        showRaf = 0;
                        if (!shown) return;
                        ui.root.classList.add('is-on');
                        measureSoon();
                    });
                });
            } else if (!show && shown) {
                shown = false;
                cancelAnimationFrame(showRaf);
                showRaf = 0;
                ui.root.classList.remove('is-on');
            }
            ui.root.classList.toggle('is-term', termOpen);
        }

        const run = show && !termOpen && !document.hidden;
        if (run && !raf) start();
        else if (!run && raf) stop();
    }

    function start() {
        lastFrame = 0;
        emaDt = 0;
        lastTick = 0;
        lastCoord = 0;
        raf = requestAnimationFrame(frame);
    }

    function stop() {
        cancelAnimationFrame(raf);
        raf = 0;
    }

    /* ---------- the loop ---------- */

    function frame(t) {
        raf = requestAnimationFrame(frame);

        // fps: EMA of frame deltas; ignore pauses (tab switches, long tasks)
        if (lastFrame) {
            const dt = t - lastFrame;
            if (dt > 0 && dt < 250) emaDt = emaDt ? emaDt + (dt - emaDt) * 0.08 : dt;
        }
        lastFrame = t;

        if (t - lastCoord >= COORD_MS) {
            lastCoord = t;
            pointerTick();
        }
        if (t - lastTick >= TICK_MS) {
            lastTick = t;
            tick(t);
        }
    }

    function setFlag(name, on, cls) {
        if (flags[name] === on) return;
        flags[name] = on;
        ui.root.classList.toggle(cls, on);
    }

    function pointerTick() {
        const p = ctx.pointer || {};
        const inside = !!p.inside && p.type !== 'touch';
        if (inside !== ptrIn) {
            ptrIn = inside;
            ui.coords.classList.toggle('is-idle', !inside);
            if (!inside) {
                ptrX = ptrY = -1;
                ui.cx.textContent = '----';
                ui.cy.textContent = '----';
            }
        }
        if (inside) {
            const x = Math.max(0, Math.min(9999, Math.round(p.x)));
            const y = Math.max(0, Math.min(9999, Math.round(p.y)));
            if (x !== ptrX) { ptrX = x; ui.cx.textContent = pad(x, 4); }
            if (y !== ptrY) { ptrY = y; ui.cy.textContent = pad(y, 4); }
        }

        // step out of the way: fade the panel / pill / readout when the pointer comes close
        setFlag('near', inside && p.x < geo.panelRight + 48 && p.y > geo.panelTop - 48, 'is-near');
        setFlag('nearCoords', inside && p.x > geo.coordsLeft - 40 && p.y > geo.coordsTop - 36, 'is-near-coords');
    }

    function tick(t) {
        const st = stats();

        // uptime (since main.js started)
        const up = Math.max(0, Math.floor((performance.now() - (st.start || t0)) / 1000));
        if (up !== lastUp) {
            lastUp = up;
            ui.uptime.set(hms(up));
        }

        // packets: the shown count chases the real one, so big jumps roll up
        const pk = Math.max(0, Math.floor(st.packets) || 0);
        if (pk < shownPackets) shownPackets = pk;
        if (pk !== shownPackets) {
            const gap = pk - shownPackets;
            shownPackets = gap > 40 ? shownPackets + Math.ceil(gap * 0.45) : pk;
            ui.packets.set(pad(shownPackets % 1e7, 7));
        }

        // alerts
        const al = Math.max(Math.floor(st.detections) || 0, seenDetections);
        if (al !== shownAlerts) {
            const rose = shownAlerts >= 0 && al > shownAlerts;
            shownAlerts = al;
            ui.alerts.set(pad(al % 1000, 3));
            ui.pillOdo.set(pad(al % 1000, 3));
            if (rose) flashAlerts();
        }

        if (pending.length) flushLog();

        if (sectorDirty) {
            sectorDirty = false;
            renderSector();
        }

        sample(t, pk);

        if (t - lastFps >= FPS_MS && emaDt) {
            lastFps = t;
            const fps = Math.max(1, Math.min(999, Math.round(1000 / emaDt)));
            if (fps !== shownFps) {
                shownFps = fps;
                ui.fpsEl.textContent = String(fps);
                ui.fpsEl.dataset.level = fps < 24 ? 'bad' : fps < 45 ? 'warn' : '';
            }
        }
    }

    /* ---------- sparkline ---------- */

    function sample(t, pk) {
        // the first sample backfills from page start; after a pause (terminal,
        // hidden tab, fx off) the gap is filled the same way, with the average
        // rate over it, so the chart's time axis stays honest
        const since = lastSampleT || stats().start || t0;
        if (t - since > 4 * TICK_MS) {
            const gap = t - since;
            const avg = Math.max(0, (pk - (lastSampleT ? lastSampleP : 0)) / (gap / 1000));
            const n = Math.min(SAMPLES, Math.round(gap / TICK_MS) - 1);
            for (let i = 0; i < n; i++) {
                samples.push(avg);
                marks.push(0);
            }
            win.length = 0;
        }

        win.push({ t, p: pk });
        while (win.length > 1 && t - win[0].t > 1000) win.shift();
        const span = (t - win[0].t) / 1000;
        const rate = span > 0.2 ? Math.max(0, (pk - win[0].p) / span) : (samples[samples.length - 1] || 0);

        samples.push(rate);
        marks.push(markNext);
        markNext = 0;
        while (samples.length > SAMPLES) samples.shift();
        while (marks.length > SAMPLES) marks.shift();
        lastSampleT = t;
        lastSampleP = pk;

        const r = Math.round(rate);
        if (r !== shownRate) {
            shownRate = r;
            ui.rateEl.textContent = String(r);
        }
        if (mode === 'full') drawSpark();
    }

    function drawSpark() {
        if (!samples.length) {
            if (sparkShown) {
                sparkShown = false;
                ui.line.setAttribute('visibility', 'hidden');
                ui.area.setAttribute('visibility', 'hidden');
                ui.markPath.setAttribute('d', '');
                ui.dot.setAttribute('cx', '-20');
                ui.halo.hidden = true;
                lastMarks = ''; haloX = haloY = NaN;
            }
            return;
        }
        let max = 0;
        for (let i = 0; i < samples.length; i++) if (samples[i] > max) max = samples[i];
        const target = Math.max(8, max * 1.2);
        // rescale quickly upward, slowly downward, so the line doesn't jump around
        scaleMax += (target - scaleMax) * (target > scaleMax ? 0.5 : 0.06);

        const w = SPARK_W - 4;              // leave room for the head dot
        const top = 3;
        const bottom = SPARK_H - 2;
        const dx = w / (SAMPLES - 1);
        const n = samples.length;
        const off = SAMPLES - n;
        let marksD = '';
        let x = 0;
        let y = bottom;
        // the history not filled yet collapses onto the first sample (zero-length segments)
        for (let i = 0; i < SAMPLES; i++) {
            const si = i < off ? 0 : i - off;
            x = (i < off ? off : i) * dx;
            y = bottom - Math.min(1, samples[si] / scaleMax) * (bottom - top);
            linePts[i].x = x; linePts[i].y = y;
            areaPts[i + 1].x = x; areaPts[i + 1].y = y;
            if (i >= off && marks[si]) marksD += 'M' + x.toFixed(1) + ' 0V' + SPARK_H;
        }
        areaPts[0].x = off * dx; areaPts[0].y = SPARK_H;
        areaPts[SAMPLES + 1].x = x; areaPts[SAMPLES + 1].y = SPARK_H;
        if (!sparkShown) {
            sparkShown = true;
            ui.line.removeAttribute('visibility');
            ui.area.removeAttribute('visibility');
            ui.halo.hidden = false;
        }
        if (marksD !== lastMarks) {
            lastMarks = marksD;
            ui.markPath.setAttribute('d', marksD);
        }
        const cx = Math.round(x * 10) / 10, cy = Math.round(y * 10) / 10;
        if (cx !== haloX || cy !== haloY) {
            haloX = cx; haloY = cy;
            ui.dot.setAttribute('cx', cx);
            ui.dot.setAttribute('cy', cy);
            ui.halo.style.translate = cx + 'px ' + cy + 'px';
        }
    }

    /* ---------- alerts + log ---------- */

    function flashAlerts() {
        // red-alert storms fire ~3 detections/s: let a running flash finish instead of
        // restarting it every few hundred ms
        const now = performance.now();
        if (now - lastFlash < 900) return;
        lastFlash = now;
        // two identical keyframes toggled: restarts the flash without a reflow
        ui.flashFlip = !ui.flashFlip;
        for (const n of [ui.alertsRow, ui.pill]) {
            n.classList.toggle('is-flash-a', ui.flashFlip);
            n.classList.toggle('is-flash-b', !ui.flashFlip);
        }
    }

    function flushLog() {
        const items = pending.splice(0, pending.length);
        if (ui.idle.isConnected) ui.idle.remove();
        for (const item of items) {
            const li = h('li', `hud-log-line is-new${item.kind ? ` hud-log-line--${item.kind}` : ''}`);
            li.append(h('span', 'hud-log-t', item.time), h('i', 'hud-log-mark'), h('span', 'hud-log-r', item.rule));
            ui.log.prepend(li);
        }
        while (ui.log.children.length > LOG_LINES) ui.log.lastElementChild.remove();
        // older lines slide down a line while the new one fades in
        if (typeof ui.log.animate === 'function') {
            ui.log.animate(
                [{ transform: `translateY(-${Math.min(items.length, LOG_LINES) * 14}px)` }, { transform: 'translateY(0)' }],
                { duration: 380, easing: 'cubic-bezier(.16, 1, .3, 1)' },
            );
        }
    }

    function queueLog(rule, kind = '') {
        pending.push({ time: clock(), rule, kind });
        if (pending.length > LOG_LINES) pending.shift();
    }

    /* ---------- sector ---------- */

    function renderSector() {
        const [num, name] = SECTORS[sector] || ['--', String(sector || '').slice(0, 14)];
        const text = `${num} / ${name}`;
        if (ui.sectorEl.textContent === text) return;
        ui.sectorEl.textContent = text;
        if (typeof ui.sectorEl.animate === 'function' && shown) {
            // typewriter reveal, clipped from the left (no layout involved)
            ui.sectorEl.animate(
                [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
                { duration: 360, easing: `steps(${text.length}, end)` },
            );
        }
    }

    // Fallback for when the scroll module is missing or quiet: a thin line at
    // 45% of the viewport picks the section. Retired by the first `section` event.
    let io = null;
    if ('IntersectionObserver' in window) {
        io = new IntersectionObserver((entries) => {
            if (gotSectionEvent) return;
            for (const e of entries) {
                if (e.isIntersecting && SECTORS[e.target.id]) {
                    sector = e.target.id;
                    sectorDirty = true;
                }
            }
        }, { rootMargin: '-45% 0px -55% 0px' });
        Object.keys(SECTORS).forEach((id) => {
            const n = document.getElementById(id);
            if (n) io.observe(n);
        });
    }

    /* ---------- geometry (resize only) ---------- */

    let measureTimer = 0;
    function measureSoon() {
        clearTimeout(measureTimer);
        // after the entrance transition settles
        measureTimer = setTimeout(measure, 700);
    }

    // Full panel only if every content block starts right of it; otherwise the pill.
    function applyMode() {
        if (!ui) return;
        let next = forcedMode === 'full' || forcedMode === 'pill' ? forcedMode : '';
        if (!next) {
            let left = Infinity;
            document.querySelectorAll(CONTENT_SEL).forEach((n) => {
                const r = n.getBoundingClientRect();
                if (r.width > 0 && r.height > 0 && r.left < left) left = r.left;
            });
            next = left >= PANEL_ROOM ? 'full' : 'pill';
        }
        if (next === mode) return;
        mode = next;
        ui.root.classList.toggle('is-pill', mode === 'pill');
        if (mode === 'full') drawSpark();
    }

    function measure() {
        geo.w = window.innerWidth;
        geo.h = window.innerHeight;
        if (!ui) return;
        applyMode();
        const pr = (mode === 'full' ? ui.panel : ui.pill).getBoundingClientRect();
        const cr = ui.coords.getBoundingClientRect();
        geo.panelRight = pr.right;
        geo.panelTop = pr.top;
        geo.coordsLeft = cr.left;
        geo.coordsTop = cr.top;
        checkHeader();
    }

    // The top brackets must never touch the fixed header. Measured only while the
    // header sits in its resting place (not slid away by the scroll module).
    function checkHeader() {
        const header = document.querySelector('.site-header');
        if (!header || !ui) return;
        const shell = header.querySelector('.nav-shell') || header;
        const r = shell.getBoundingClientRect();
        if (r.top < 0 || r.height === 0) return;
        const zone = 12 + 18 + 10;  // inset + arm + breathing room
        const hit = r.top < zone && (r.left < zone || r.right > geo.w - zone);
        ui.root.classList.toggle('is-tight-top', hit);
    }

    /* ---------- events ---------- */

    ctx.on('detection', (d) => {
        seenDetections++;
        markNext++;
        queueLog(d && d.rule ? String(d.rule) : 'detection');
    });

    ctx.on('section', (d) => {
        if (!d || !d.id) return;
        gotSectionEvent = true;
        if (io) { io.disconnect(); io = null; }
        if (d.id !== sector) {
            sector = d.id;
            sectorDirty = true;
        }
    });

    ctx.on('alert', (d) => {
        queueLog(d && d.on ? 'incident_declared' : 'incident_closed', d && d.on ? 'inc' : 'sys');
    });

    ctx.on('terminal', (d) => {
        termOpen = !!(d && d.open);
        sync();
    });

    ctx.on('fx', () => sync());
    ctx.on('ready', () => { if (ui && shown) measure(); });

    document.addEventListener('visibilitychange', sync);

    let resizeTimer = 0;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { measure(); sync(); }, 150);
    }, { passive: true });

    const onMQ = () => sync();
    wideMQ.addEventListener?.('change', onMQ);
    fineMQ.addEventListener?.('change', onMQ);

    /* ---------- entrance ---------- */

    Promise.resolve(ctx.bootDone)
        .catch(() => {})
        .then(() => new Promise((r) => setTimeout(r, ENTER_DELAY)))
        .then(() => {
            entered = true;
            sync();
        });

    return {
        get el() { return ui && ui.root; },
        get running() { return !!raf; },
        get mode() { return mode; },
        log: (rule) => queueLog(String(rule)),
    };
}
