/* ==========================================================================
   js/fx/terminal.js — the hidden shell + the red-alert easter egg.

   - ` or ~ anywhere (not while typing in a field, no Ctrl/Meta/Alt), or a
     click on any [data-open-terminal], opens a modal shell. It is a real
     dialog: role=dialog + aria-modal, focus trapped inside, everything else
     in <body> made `inert`, focus handed back to the opener on close.
   - Every answer is read from the page's own DOM (h3s, .when, .hero-bio,
     marquee items, footer links, .dossier-code) when the command runs, so
     the shell can never drift from the resume. Output is built from DOM
     nodes + textContent only: user input is never parsed as HTML or run.
   - `alert`, `rm -rf /` and the Konami code run the red-alert sequence:
     ctx.setAlert(true) → banner + 5s countdown → ctx.setAlert(false) →
     "threat contained" for 1.5s → gone. Esc cancels early.
   - `reboot` closes the shell and replays the boot sequence (boot module).
   - fx off: same features, no animation (the hex dump prints statically).

   Emits:   terminal { open }, detection { x, y, rule: 'sudo_attempt' }
   Calls:   ctx.setTheme, ctx.setFx, ctx.setAlert, ctx.modules.boot.replay()
   Listens: alert (keeps the banner in sync if someone else turns it off)
   Flags:   html[data-terminal="open"] while the shell is open
   Returns: { open(), close(), toggle(), run(cmd), alert(), contain() }
   ========================================================================== */

const PS1 = 'guest@okjoker:~$';
const TITLE = 'guest@okjoker.win: ~';
const SECTION_NAMES = ['work', 'projects', 'education', 'contact', 'top'];
const SECTIONS = {
    work: '#work', experience: '#work', projects: '#projects', education: '#education', edu: '#education',
    certs: '#education', contact: '#contact', top: '#top', home: '#top', '..': '#top',
};
const FILES = ['profile.yml', 'work.log', 'edu.txt', 'contact.sh'];
const COMMAND_NAMES = [
    'help', 'whoami', 'work', 'experience', 'projects', 'education', 'certs', 'skills', 'contact',
    'open', 'cd', 'ls', 'cat', 'theme', 'fx', 'pwd', 'date', 'echo', 'history', 'clear', 'exit',
    'sudo', 'alert', 'hack', 'matrix', 'reboot', 'rm',
];
const ARGS = {
    open: SECTION_NAMES, cd: SECTION_NAMES, cat: FILES, ls: ['projects/'],
    theme: ['dark', 'light'], fx: ['on', 'off'], sudo: ['rm'],
};
const HELP = [
    ['help', 'list commands'],
    ['whoami', 'who runs this box'],
    ['work', 'roles + dates'],
    ['projects', 'things i built + repos'],
    ['education', 'school + certs'],
    ['skills', 'the tool belt'],
    ['contact', 'email, phone, linkedin, github'],
    ['open <section>', 'jump to work | projects | education | contact | top'],
    ['ls, cat <file>', 'read the files'],
    ['theme [dark|light]', 'flip the lights'],
    ['fx [on|off]', 'motion effects'],
    ['history, clear, exit', 'the usual'],
];
const KONAMI = ['arrowup', 'arrowup', 'arrowdown', 'arrowdown', 'arrowleft', 'arrowright', 'arrowleft', 'arrowright', 'b', 'a'];
const ALERT_SECONDS = 5;
const CONTAINED_MS = 1500;
const MAX_NODES = 500;   // output blocks kept; older ones are dropped
const SKIP = /^(SCRIPT|STYLE|TEMPLATE|svg|SVG)$/;

// figlet "standard", smushed by hand: 35 columns, fits a 360px phone at 13px
const LOGO = [
    String.raw`       _     _       _             `,
    String.raw`  ___ | | __(_) ___ | | _____ _ __ `,
    String.raw` / _ \| |/ /| |/ _ \| |/ / _ \ '__|`,
    String.raw`| (_) |   < | | (_) |   <  __/ |   `,
    String.raw` \___/|_|\_\/ |\___/|_|\_\___|_|   `,
    String.raw`          |__/                     `,
].join('\n');

/* ---------- tiny DOM helpers (no innerHTML anywhere) ---------- */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, cls, ...kids) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    for (const k of kids.flat(Infinity)) {
        if (k === null || k === undefined || k === false) continue;
        el.append(k instanceof Node ? k : String(k));   // strings become text nodes
    }
    return el;
}

function deco(el) {
    el.setAttribute('aria-hidden', 'true');
    return el;
}

// Readable text of an element: skips aria-hidden descendants, so text that
// another module animates (sr-only real text + aria-hidden glyphs) reads right.
function txt(el, keepSpace = false) {
    if (!el) return '';
    let s = '';
    const walk = (node) => {
        for (const ch of node.childNodes) {
            if (ch.nodeType === 3) s += ch.nodeValue;
            else if (ch.nodeType === 1 && ch.getAttribute('aria-hidden') !== 'true' && !SKIP.test(ch.tagName)) walk(ch);
        }
    };
    walk(el);
    if (!s.trim()) s = el.getAttribute('aria-label') || el.textContent || '';
    return keepSpace ? s : s.replace(/\s+/g, ' ').trim();
}

function pretty(url) {
    return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}

function link(href, label) {
    const a = h('a', 'term-link', label || pretty(href));
    a.href = href;
    if (/^https?:/i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
    }
    return a;
}

// Inline content of a page element as safe nodes: text, links (re-created),
// <strong> and <code> mapped to styled spans. Everything else is flattened.
function inline(el) {
    const parts = [];
    const walk = (node) => {
        for (const ch of node.childNodes) {
            if (ch.nodeType === 3) parts.push(ch.nodeValue.replace(/\s+/g, ' '));
            else if (ch.nodeType !== 1 || ch.getAttribute('aria-hidden') === 'true' || SKIP.test(ch.tagName)) continue;
            else if (ch.tagName === 'A' && ch.hasAttribute('href')) parts.push(link(ch.href, txt(ch)));
            else if (ch.tagName === 'STRONG' || ch.tagName === 'B') parts.push(h('span', 'term-hl', txt(ch)));
            else if (ch.tagName === 'CODE') parts.push(h('span', 'term-code', txt(ch)));
            else walk(ch);
        }
    };
    if (el) walk(el);
    if (typeof parts[0] === 'string') parts[0] = parts[0].replace(/^\s+/, '');
    const n = parts.length - 1;
    if (typeof parts[n] === 'string') parts[n] = parts[n].replace(/\s+$/, '');
    return parts;
}

function readProfile() {
    const lines = $$('.dossier-code .line');
    if (lines.length) return lines.map((l) => txt(l, true).replace(/\s+$/, '')).join('\n').trim();
    return txt($('.dossier-code'), true).trim();
}

function lcp(list) {
    let s = list[0] || '';
    for (const x of list) while (!x.startsWith(s)) s = s.slice(0, -1);
    return s;
}

function isNuke(argv) {
    const t = argv.map((s) => s.toLowerCase());
    if (t[0] === 'sudo') t.shift();
    if (t[0] !== 'rm') return false;
    const flags = t.filter((s) => s.startsWith('-')).join('');
    return /r/.test(flags) && /f/.test(flags) && t.some((s) => s === '/' || s === '/*');
}

const isToggleKey = (e) => e.key === '`' || e.key === '~' || (e.key === 'Dead' && e.code === 'Backquote');
const isTyping = (el) => !!(el && el.nodeType === 1
    && (el.isContentEditable || el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')));

/* ========================================================================== */

export default function init(ctx) {
    const doc = document;
    const root = doc.documentElement;
    const profileSnap = readProfile();   // before any typewriter touches it

    /* ---------- build the dialog ---------- */

    const input = h('input', 'term-input');
    input.type = 'text';
    input.id = 'okj-term-input';
    const inputAttrs = {
        autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false',
        enterkeyhint: 'send', 'aria-label': 'Command',
    };
    for (const [k, v] of Object.entries(inputAttrs)) input.setAttribute(k, v);

    const mirrorPre = h('span', 'term-mirror-pre');
    const caret = h('span', 'term-caret');
    const mirror = deco(h('span', 'term-mirror', mirrorPre, caret));
    const form = h('form', 'term-form',
        deco(h('span', 'term-ps1', PS1)),
        h('span', 'term-fieldwrap', h('span', 'term-field', input, mirror)));
    form.setAttribute('autocomplete', 'off');

    const out = h('div', 'term-out');
    out.setAttribute('role', 'log');
    out.setAttribute('aria-live', 'polite');
    const body = h('div', 'term-body', out, form);

    const closeBtn = h('button', 'term-close', h('span', 'term-close-hint', 'esc'), deco(h('span', 'term-close-x', '×')));
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close terminal');
    const bar = h('div', 'term-bar',
        deco(h('span', 'term-dots', h('i'), h('i'), h('i'))),
        deco(h('span', 'term-title', TITLE)),
        closeBtn);

    const win = h('div', 'term-win', bar, body);
    win.id = 'okj-term';
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    win.setAttribute('aria-label', 'Terminal');
    const backdrop = h('div', 'term-backdrop');
    const term = h('div', 'term', backdrop, win);
    term.hidden = true;

    // red-alert layer: always in the DOM (empty) so the status region announces
    const aIcon = deco(h('span', 'term-alert-icon'));
    const aMsg = h('span', 'term-alert-msg');
    const aCount = deco(h('span', 'term-alert-count'));
    const aDrain = deco(h('span', 'term-alert-drain'));
    const aBar = h('div', 'term-alert-bar', aIcon, aMsg, aCount, aDrain);
    aBar.setAttribute('role', 'status');
    const alertEl = h('div', 'term-alert', deco(h('div', 'term-alert-vignette')), aBar);

    doc.body.append(alertEl, term);

    for (const b of $$('[data-open-terminal]')) {
        b.setAttribute('aria-haspopup', 'dialog');
        b.setAttribute('aria-expanded', 'false');
        b.setAttribute('aria-controls', 'okj-term');
    }

    /* ---------- state ---------- */

    let isOpen = false;
    let greeted = false;
    let returnTo = null;
    let inerted = [];
    let closeTimer = 0;
    let busy = false;        // a command is mid-sequence (alert / reboot / jump)
    let stream = null;       // running hex dump { timer, done }
    const hist = [];
    let hIdx = 0;
    let draft = '';

    /* ---------- output ---------- */

    const scrollDown = () => { body.scrollTop = body.scrollHeight; };

    function prune() {
        while (out.childElementCount > MAX_NODES) out.firstElementChild.remove();
        scrollDown();
    }

    function print(content, cls) {
        const line = h('div', cls ? `term-line ${cls}` : 'term-line', content);
        out.append(line);
        prune();
        return line;
    }

    // aligned two-column block; --k = widest key in ch
    function rows(list, cls) {
        const block = h('div', cls ? `term-rows ${cls}` : 'term-rows');
        block.style.setProperty('--k', `${Math.max(4, ...list.map((r) => String(r[0]).length)) + 2}ch`);
        for (const [k, v] of list) block.append(h('div', 'term-row', h('span', 'term-k', k), h('span', 'term-v', v)));
        out.append(block);
        prune();
        return block;
    }

    const ok = (s) => h('span', 'term-ok', s);
    const echoLine = (text, extra) => print([deco(h('span', 'term-ps1', PS1)), ' ', text, extra], 'term-echo');

    function motd() {
        out.append(deco(h('pre', 'term-logo', LOGO)));
        print(`last login: ${new Date().toString().slice(0, 24)} on ttys000`, 'term-dim');
        print(['welcome, guest. you found the shell on ', ok('okjoker.win'), '.']);
        print(['type ', h('span', 'term-hl', 'help'), ' to list commands',
            h('span', 'term-keyhint', ' · ', h('kbd', 'term-kbd', 'tab'), ' completes · ', h('kbd', 'term-kbd', 'esc'), ' closes')], 'term-dim');
    }

    /* ---------- commands (all content read live from the page) ---------- */

    function cmdHelp() {
        rows(HELP.map(([k, d]) => [k, h('span', 'term-dim', d)]), 'term-rows--help');
        print('there are a few more. poke around.', 'term-dim term-gap');
    }

    function cmdWhoami() {
        const name = txt($('#hero-name'));
        const role = txt($('.hero-role-title'));
        const rot = ($('[data-rotate]')?.dataset.rotate || '').split('|').map((s) => s.trim()).filter(Boolean);
        if (name) print(name, 'term-hl term-big');
        if (role) print(role, 'term-ok');
        if (rot.length) print(rot.join(' · '), 'term-dim');
        for (const p of $$('.hero-bio p')) print(inline(p), 'term-para');
    }

    function cmdWork() {
        const items = $$('#work .entry').map((e) => [txt($('.when', e)), h('span', 'term-hl', txt($('h3', e)))]);
        if (!items.length) return print('work: nothing here', 'term-dim');
        rows(items, 'term-rows--stack');
        print(['more: ', ok('cat work.log'), ' · ', ok('open work')], 'term-dim term-gap');
    }

    function cmdProjects() {
        const items = $$('#projects .entry').map((e) => {
            const a = $('a.repo-link, .entry-head a[href]', e);
            return [txt($('h3', e)), a ? link(a.href) : h('span', 'term-dim', '—')];
        });
        if (!items.length) return print('projects: nothing here', 'term-dim');
        rows(items);
        print(['the full write-ups: ', ok('open projects')], 'term-dim term-gap');
    }

    function cmdEducation() {
        const items = $$('#education .entry').map((e) => [txt($('.when', e)), h('span', 'term-hl', txt($('h3', e)))]);
        if (!items.length) return print('education: nothing here', 'term-dim');
        rows(items, 'term-rows--stack');
        print(['more: ', ok('certs'), ' · ', ok('cat edu.txt')], 'term-dim term-gap');
    }

    function cmdCerts() {
        const certs = $$('#education .cert');
        if (!certs.length) return print('certs: none found', 'term-dim');
        certs.forEach((c, i) => {
            if (i) print('');
            print([h('span', 'term-hl', txt($('h3', c))), h('span', 'term-dim', `  ${txt($('.when', c))}`)]);
            for (const p of $$('p', c)) print(inline(p), 'term-indent');
        });
    }

    function cmdSkills() {
        const seen = new Set();
        const chips = [];
        for (const s of $$('.marquee-track span')) {
            const t = txt(s);
            if (!t || seen.has(t.toLowerCase())) continue;
            seen.add(t.toLowerCase());
            chips.push(h('span', 'term-chip', t));
        }
        if (!chips.length) return print('skills: none found', 'term-dim');
        print(chips, 'term-chips');
    }

    function contactRows() {
        const seen = new Set();
        const list = [];
        for (const a of $$('#contact a[href]')) {
            const href = a.getAttribute('href') || '';
            if (!/^(mailto:|tel:|https?:)/i.test(href) || seen.has(a.href)) continue;
            seen.add(a.href);
            const label = /^mailto:/i.test(href) ? 'email'
                : /^tel:/i.test(href) ? 'phone'
                : /linkedin\./i.test(href) ? 'linkedin'
                : /github\./i.test(href) ? 'github' : txt(a).toLowerCase();
            list.push([label, link(a.href, /^(mailto|tel):/i.test(href) ? txt(a) : pretty(a.href))]);
        }
        return list;
    }

    function cmdContact() {
        const list = contactRows();
        if (!list.length) return print('contact: nothing here', 'term-dim');
        rows(list);
    }

    function cmdOpen(args, rest, argv) {
        const key = (args[0] || 'top').replace(/^[#~]\/?|\/$/g, '') || 'top';
        const sel = SECTIONS[key];
        const el = sel && $(sel);
        if (!el) return print(`no such section: ${argv[0]}. try: ${SECTION_NAMES.join(', ')}`, 'term-err');
        print(['→ ', ok(sel)], 'term-dim');
        const go = () => {
            close({ focus: el });
            const behavior = ctx.fx ? 'smooth' : 'auto';
            if (sel === '#top') window.scrollTo({ top: 0, behavior });
            else el.scrollIntoView({ behavior, block: 'start' });
        };
        if (ctx.fx) {
            busy = true;
            setTimeout(() => { busy = false; go(); }, 220);
        } else go();
    }

    function cmdLs(args) {
        if (/^(~\/|\.\/)?projects\/?$/.test(args[0] || '')) {
            const names = $$('#projects .window-title').map((t) => txt(t).split('/').filter(Boolean).pop());
            return print(names.map((n) => [h('span', 'term-dir', `${n}/`), '  ']));
        }
        print([FILES.map((f) => [h('span', f.endsWith('.sh') ? 'term-exec' : 'term-file', f), '  ']), h('span', 'term-dir', 'projects/')]);
    }

    function catProfile() {
        let text = readProfile();
        if (profileSnap.length > text.length) text = profileSnap;
        if (!text) return print('cat: profile.yml: empty', 'term-dim');
        const block = h('div', 'term-yaml');
        for (const ln of text.split('\n')) {
            const m = ln.match(/^(\s*)([\w.-]+)(:)(.*)$/);
            block.append(m
                ? h('div', 'term-line', m[1], h('span', 'term-k', m[2]), h('span', 'term-dim', m[3]), h('span', /●/.test(m[4]) ? 'term-ok' : 'term-v', m[4]))
                : h('div', 'term-line', ln));
        }
        out.append(block);
        prune();
    }

    function dumpEntry(e) {
        const when = $('.when', e);
        print([h('span', 'term-hl', txt($('h3', e))), when ? h('span', 'term-dim', `  ${txt(when)}`) : null]);
        for (const el of $$('h4, p, li', e)) {
            if (el.closest('[aria-hidden="true"]')) continue;
            if (el.tagName === 'H4') print(['## ', txt(el)], 'term-ok term-sub');
            else if (el.tagName === 'LI') print(['- ', inline(el)], 'term-li');
            else print(inline(el), el.matches('.sub, .tools') ? 'term-dim term-indent' : 'term-indent');
        }
    }

    function dumpSection(sel, name) {
        const sec = $(sel);
        if (!sec) return print(`cat: ${name}: No such file or directory`, 'term-err');
        print(`# ${name}`, 'term-dim');
        $$('.entry', sec).forEach((e, i) => {
            if (i) print('');
            dumpEntry(e);
        });
    }

    function cmdCat(args, rest, argv) {
        if (!args.length) return print('usage: cat <file>', 'term-err');
        const f = args[0].replace(/^(~\/|\.\/)/, '');
        if (f === 'profile.yml') return catProfile();
        if (f === 'work.log') return dumpSection('#work', 'work.log');
        if (f === 'edu.txt') return dumpSection('#education', 'edu.txt');
        if (f === 'contact.sh') {
            print('#!/bin/sh', 'term-dim');
            return rows(contactRows());
        }
        if (/^projects\/?$/.test(f)) return print(`cat: ${argv[0]}: Is a directory`, 'term-err');
        print(`cat: ${argv[0]}: No such file or directory`, 'term-err');
    }

    function cmdTheme(args) {
        const want = args[0] || (ctx.theme === 'dark' ? 'light' : 'dark');
        if (want !== 'dark' && want !== 'light') return print('usage: theme [dark|light]', 'term-err');
        if (want === ctx.theme) return print(`theme: already ${want}`, 'term-dim');
        ctx.setTheme(want, win);
        print(['theme → ', ok(want)]);
    }

    function cmdFx(args) {
        const a = args[0];
        const want = a === 'on' ? true : a === 'off' ? false : a ? null : !ctx.fx;
        if (want === null) return print('usage: fx [on|off]', 'term-err');
        ctx.setFx(want);
        print(['fx → ', ok(want ? 'on' : 'off')]);
    }

    function cmdHistory() {
        hist.forEach((l, i) => print([h('span', 'term-dim', String(i + 1).padStart(4, ' ')), '  ', l]));
    }

    function clearScreen() {
        out.replaceChildren();
        scrollDown();
    }

    function cmdSudo() {
        print('nice try. this incident will be reported.', 'term-err');
        if (ctx.stats) ctx.stats.detections = (ctx.stats.detections || 0) + 1;
        ctx.emit('detection', { x: window.innerWidth / 2, y: window.innerHeight / 2, rule: 'sudo_attempt' });
    }

    function cmdRm(args, rest, argv) {
        if (!argv.length) return print('rm: missing operand', 'term-err');
        print(`rm: cannot remove '${argv[argv.length - 1]}': Read-only file system`, 'term-err');
    }

    // `alert` and `rm -rf /`: say something, glitch, get out of the way, sound the alarm
    function nuke(fromRm) {
        if (fromRm) {
            print("rm: it is dangerous to operate recursively on '/'", 'term-err');
            print('rm: use --no-preserve-root to override this failsafe', 'term-err');
        }
        print('!! intrusion detected. containment protocol engaged.', 'term-err term-hl');
        busy = true;
        if (ctx.fx) win.classList.add('is-glitch');
        setTimeout(() => {
            busy = false;
            win.classList.remove('is-glitch');
            close();
            redAlert();
        }, ctx.fx ? 850 : 450);
    }

    function stopStream() {
        if (!stream) return;
        const s = stream;
        stream = null;
        clearInterval(s.timer);
        s.done();
    }

    function cmdHack() {
        const fs = parseFloat(getComputedStyle(out).fontSize) || 14;
        const wide = out.clientWidth / (fs * 0.6) >= 80;
        const n = wide ? 16 : 8;
        let addr = Math.floor(Math.random() * 0xffff00) & ~0xf;
        const lineOf = () => {
            let hex = '';
            let asc = '';
            for (let i = 0; i < n; i++) {
                const b = Math.floor(Math.random() * 256);
                hex += b.toString(16).padStart(2, '0') + (wide && i === 7 ? '  ' : ' ');
                asc += b > 32 && b < 127 ? String.fromCharCode(b) : '.';
            }
            const s = `${addr.toString(16).padStart(wide ? 8 : 6, '0')}  ${hex} ${wide ? `|${asc}|` : asc}`;
            addr += n;
            return s;
        };
        print('dumping /dev/mem ...', 'term-dim');
        const dump = deco(h('div', 'term-dump'));
        out.append(dump);
        const done = () => print('just kidding.', 'term-ok');
        if (!ctx.fx) {
            for (let i = 0; i < 6; i++) dump.append(h('div', null, lineOf()));
            done();
            return;
        }
        const t0 = performance.now();
        stream = {
            done,
            timer: setInterval(() => {
                for (let i = 0; i < 3; i++) {
                    const r = Math.random();
                    dump.append(h('div', r < 0.05 ? 'term-err' : r < 0.12 ? 'term-hl' : null, lineOf()));
                }
                while (dump.childElementCount > 60) dump.firstElementChild.remove();
                scrollDown();
                if (performance.now() - t0 > 2000) stopStream();
            }, 32),
        };
    }

    function cmdReboot() {
        const replay = ctx.modules?.boot?.replay;
        if (!ctx.fx || typeof replay !== 'function') {
            return print(ctx.fx ? 'reboot: not available' : 'reboot: needs fx on', 'term-dim');
        }
        print('broadcast: the system is going down for reboot NOW', 'term-err');
        busy = true;
        setTimeout(() => {
            busy = false;
            close();
            ctx.modules.boot.replay();
        }, 450);
    }

    const COMMANDS = {
        help: cmdHelp,
        whoami: cmdWhoami,
        work: cmdWork,
        experience: cmdWork,
        projects: cmdProjects,
        education: cmdEducation,
        certs: cmdCerts,
        skills: cmdSkills,
        contact: cmdContact,
        open: cmdOpen,
        cd: cmdOpen,
        ls: cmdLs,
        cat: cmdCat,
        theme: cmdTheme,
        fx: cmdFx,
        pwd: () => print('/home/guest'),
        date: () => print(new Date().toString()),
        echo: (args, rest) => print(rest),
        history: cmdHistory,
        clear: clearScreen,
        exit: () => close(),
        sudo: cmdSudo,
        alert: () => nuke(false),
        rm: cmdRm,
        hack: cmdHack,
        matrix: cmdHack,
        reboot: cmdReboot,
    };

    function exec(raw) {
        echoLine(raw);
        const line = raw.trim();
        hIdx = hist.length;
        draft = '';
        if (!line) return;
        if (hist[hist.length - 1] !== line) hist.push(line);
        if (hist.length > 100) hist.shift();
        hIdx = hist.length;

        const argv = line.split(/\s+/);
        const name = argv[0].toLowerCase();
        if (isNuke(argv)) return nuke(true);
        const fn = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : null;
        if (!fn) return print(`command not found: ${argv[0]}. try 'help'`, 'term-err');
        try {
            fn(argv.slice(1).map((a) => a.toLowerCase()), line.slice(argv[0].length).trim(), argv.slice(1));
        } catch (err) {
            print(`${name}: something broke`, 'term-err');
            console.error('[terminal]', err);
        }
    }

    /* ---------- input line: caret, history, completion ---------- */

    let caretRaf = 0;
    function syncCaret() {
        const v = input.value;
        const s = input.selectionStart ?? v.length;
        const e = input.selectionEnd ?? s;
        mirrorPre.textContent = v.slice(0, s);
        caret.textContent = v.charAt(s) || ' ';
        caret.classList.toggle('is-hidden', s !== e);
        mirror.style.transform = input.scrollLeft ? `translateX(${-input.scrollLeft}px)` : '';
        // restart the blink so the caret stays solid while typing
        caret.style.animation = 'none';
        void caret.offsetWidth;
        caret.style.animation = '';
    }
    const queueCaret = () => {
        if (!caretRaf) caretRaf = requestAnimationFrame(() => { caretRaf = 0; syncCaret(); });
    };

    function setInput(v, at = v.length) {
        input.value = v;
        input.setSelectionRange(at, at);
        queueCaret();
    }

    function histStep(d) {
        if (!hist.length) return;
        if (hIdx === hist.length) draft = input.value;
        hIdx = Math.max(0, Math.min(hist.length, hIdx + d));
        setInput(hIdx === hist.length ? draft : hist[hIdx]);
    }

    function complete() {
        const v = input.value;
        const pos = input.selectionEnd ?? v.length;
        const head = v.slice(0, pos);
        const partial = head.match(/(\S*)$/)[1];
        const before = head.slice(0, head.length - partial.length);
        const words = before.trim().split(/\s+/).filter(Boolean);
        const pool = !words.length ? COMMAND_NAMES : words.length === 1 ? (ARGS[words[0].toLowerCase()] || []) : [];
        const p = partial.toLowerCase();
        const hits = pool.filter((c) => c.startsWith(p));
        if (!hits.length) return;
        const fill = hits.length === 1 ? `${hits[0]} ` : lcp(hits);
        if (hits.length > 1 && fill.length <= p.length) {
            echoLine(v);
            print(hits.map((x) => [x, '  ']), 'term-dim');
            return;
        }
        setInput(before + fill + v.slice(pos), (before + fill).length);
    }

    function cancelLine() {
        if (stream) return stopStream();
        echoLine(input.value, h('span', 'term-dim', '^C'));
        setInput('');
        hIdx = hist.length;
        draft = '';
    }

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (busy || stream) return;
        const v = input.value;
        setInput('');
        exec(v);
    });

    input.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
        const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        if (e.key === 'ArrowUp') { e.preventDefault(); histStep(-1); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); histStep(1); }
        else if (ctrl && k === 'c' && input.selectionStart === input.selectionEnd) { e.preventDefault(); cancelLine(); }
        else if (ctrl && k === 'l') { e.preventDefault(); clearScreen(); }
        queueCaret();
    });
    for (const t of ['input', 'keyup', 'pointerup', 'focus', 'blur', 'select']) input.addEventListener(t, queueCaret);
    doc.addEventListener('selectionchange', () => { if (isOpen) queueCaret(); });

    /* ---------- open / close / focus ---------- */

    // keep the sheet above the on-screen keyboard (touch devices)
    const vv = window.visualViewport;
    function fitViewport() {
        if (!vv || !isOpen || ctx.finePointer) return;
        term.style.setProperty('--term-top', `${vv.offsetTop}px`);
        term.style.setProperty('--term-h', `${vv.height}px`);
        scrollDown();
    }
    vv?.addEventListener('resize', fitViewport);
    vv?.addEventListener('scroll', fitViewport);

    function setOpeners(open) {
        for (const b of $$('[data-open-terminal]')) b.setAttribute('aria-expanded', String(open));
    }

    function open(opener) {
        if (isOpen) return;
        isOpen = true;
        clearTimeout(closeTimer);
        returnTo = opener instanceof HTMLElement && opener !== doc.body && !term.contains(opener) ? opener : null;

        term.hidden = false;
        term.classList.remove('is-closing');
        term.classList.add('is-open');
        for (const el of doc.body.children) {
            if (el === term || el === alertEl || el.inert) continue;
            el.inert = true;
            inerted.push(el);
        }
        root.dataset.terminal = 'open';
        setOpeners(true);
        if (!greeted) {
            greeted = true;
            motd();
        }
        fitViewport();
        input.focus({ preventScroll: true });
        scrollDown();
        syncCaret();
        ctx.emit('terminal', { open: true });
    }

    function close(opts = {}) {
        if (!isOpen) return;
        isOpen = false;
        stopStream();
        win.classList.remove('is-glitch');
        for (const el of inerted) el.inert = false;
        inerted = [];
        delete root.dataset.terminal;
        setOpeners(false);

        // section targets (opts.focus, or a returnTo that was one and lost its
        // temporary tabindex on blur) are made focusable just long enough to
        // move focus there; if that still fails, fall back to <main>, else blur
        const target = opts.focus || (returnTo && returnTo.isConnected ? returnTo : null);
        const tempFocus = (el) => {
            if (el.hasAttribute('tabindex')) return;
            el.setAttribute('tabindex', '-1');
            el.dataset.termTarget = '';
            el.addEventListener('blur', () => {
                el.removeAttribute('tabindex');
                delete el.dataset.termTarget;
            }, { once: true });
        };
        let focused = false;
        for (const el of [target, doc.querySelector('main')]) {
            if (!el || focused) continue;
            if (opts.focus && el === target) tempFocus(el);
            el.focus({ preventScroll: true });
            if (doc.activeElement !== el && !el.hasAttribute('tabindex')) {
                tempFocus(el);
                el.focus({ preventScroll: true });
            }
            focused = doc.activeElement === el;
            if (!focused && el.dataset.termTarget === '') {
                el.removeAttribute('tabindex'); // never left focusable after a miss
                delete el.dataset.termTarget;
            }
        }
        if (!focused && term.contains(doc.activeElement)) doc.activeElement.blur();

        term.classList.remove('is-open');
        const finish = () => {
            term.classList.remove('is-closing');
            term.hidden = true;
        };
        if (ctx.fx) {
            term.classList.add('is-closing');
            closeTimer = setTimeout(finish, 300);
        } else finish();
        ctx.emit('terminal', { open: false });
    }

    const toggle = (opener) => (isOpen ? close() : open(opener));

    // keep Tab inside the dialog
    function trap(e) {
        const items = $$('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])', win)
            .filter((el) => el.getClientRects().length);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const a = doc.activeElement;
        const outside = !win.contains(a);
        if (e.shiftKey ? (a === first || outside) : (a === last || outside)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
        }
    }

    term.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            close();
        } else if (e.key === 'Tab') {
            // Tab completes when there is something to complete; on an empty line it moves focus
            if (e.target === input && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && input.value.trim()) {
                e.preventDefault();
                complete();
            } else trap(e);
        }
    });

    closeBtn.addEventListener('click', () => close());
    backdrop.addEventListener('click', () => close());
    body.addEventListener('click', (e) => {
        if (e.target instanceof Element && e.target.closest('a, button, input')) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;   // let people select + copy output
        input.focus({ preventScroll: true });
    });

    doc.addEventListener('click', (e) => {
        const b = e.target instanceof Element && e.target.closest('[data-open-terminal]');
        if (!b || term.contains(b)) return;
        e.preventDefault();
        toggle(b);
    });

    /* ---------- red alert ---------- */

    let alertState = 'idle';   // 'idle' | 'on' | 'contained'
    let tickTimer = 0;
    let hideTimer = 0;
    const fmt = (n) => `00:${String(Math.max(0, n)).padStart(2, '0')}`;

    function redAlert() {
        if (alertState === 'on') return;
        clearInterval(tickTimer);
        clearTimeout(hideTimer);
        alertState = 'on';
        let left = ALERT_SECONDS;
        alertEl.classList.remove('is-contained');
        alertEl.classList.add('is-on');
        aDrain.style.animation = 'none';   // restart the drain bar
        void aDrain.offsetWidth;
        aDrain.style.animation = '';
        aIcon.textContent = '⚠\uFE0E';
        aCount.textContent = fmt(left);
        aMsg.replaceChildren();
        // fill the live region a beat after it shows, so screen readers announce it
        setTimeout(() => {
            if (alertState !== 'on') return;
            aMsg.replaceChildren('INTRUSION DETECTED', deco(h('span', 'term-alert-sep', ' // ')),
                h('span', 'sr-only', ', '), h('span', 'term-alert-sub', 'containment in progress'));
        }, 60);
        ctx.setAlert?.(true);
        tickTimer = setInterval(() => {
            left -= 1;
            aCount.textContent = fmt(left);
            if (left <= 0) contain();
        }, 1000);
    }

    function contain() {
        if (alertState !== 'on') return;
        clearInterval(tickTimer);
        alertState = 'contained';
        ctx.setAlert?.(false);
        alertEl.classList.add('is-contained');
        aIcon.textContent = '✓';
        aCount.textContent = '';
        aMsg.replaceChildren('THREAT CONTAINED');
        hideTimer = setTimeout(hideAlert, CONTAINED_MS);
    }

    function hideAlert() {
        clearInterval(tickTimer);
        clearTimeout(hideTimer);
        alertState = 'idle';
        alertEl.classList.remove('is-on', 'is-contained');
        aMsg.replaceChildren();
        aIcon.textContent = '';
        aCount.textContent = '';
        if (ctx.alert) ctx.setAlert?.(false);
    }

    // someone else switched red alert off: follow along
    ctx.on('alert', (d) => {
        if (!d?.on && alertState === 'on') contain();
    });

    /* ---------- global keys: toggle, Konami, Esc ---------- */

    let kIdx = 0;
    function konami(key) {
        const k = (key || '').toLowerCase();
        if (k === KONAMI[kIdx]) {
            kIdx += 1;
            if (kIdx === KONAMI.length) {
                kIdx = 0;
                redAlert();
            }
        } else {
            kIdx = k === 'arrowup' ? (kIdx === 2 ? 2 : 1) : 0;
        }
    }

    doc.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        const inTerm = e.target instanceof Node && term.contains(e.target);
        const mod = e.ctrlKey || e.metaKey || e.altKey;
        if (isOpen) {
            // focus somehow outside the dialog (e.g. on <body>)
            if (!inTerm && (e.key === 'Escape' || (isToggleKey(e) && !mod && !isTyping(e.target)))) {
                e.preventDefault();
                close();
            }
            return;
        }
        if (inTerm) return;   // the dialog just closed on this very keypress
        if (e.key === 'Escape') {
            if (alertState === 'on') contain();
            else if (alertState === 'contained') hideAlert();
            return;
        }
        if (mod || isTyping(e.target)) return;
        if (isToggleKey(e)) {
            if (e.repeat || ctx.booting) return;
            e.preventDefault();   // don't type the backtick into the input we're about to focus
            kIdx = 0;
            open(doc.activeElement);
            return;
        }
        konami(e.key);
    });

    return {
        open: () => open(doc.activeElement),
        close: () => close(),
        toggle: () => toggle(doc.activeElement),
        run(cmd) {
            open(doc.activeElement);
            exec(String(cmd));
        },
        alert: redAlert,
        contain,
    };
}
