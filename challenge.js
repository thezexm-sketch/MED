/* =====================================================================
   Online challenge — asamcqs test build (Dec 2026)
   Two players, same exam, live progress, first to finish wins.

   Storage: one small doc per challenge in the existing "leaderboard"
   collection, id = challenge_<CODE>. It is the only place a signed-in
   user can create a doc besides their own user document, and it is
   tiny, so a whole challenge costs a handful of reads/writes and no
   meaningful egress. No rules change is needed for it to work.
   ===================================================================== */
import {
    doc, getDoc, setDoc, updateDoc, deleteDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

(function () {
    'use strict';

    var COL = 'leaderboard';
    var PREFIX = 'challenge_';
    var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var START_DELAY_MS = 6000;      // countdown after the guest joins
    var PROG_MIN_MS = 8000;         // min gap between progress writes
    var PROG_STEP = 3;              // ...or every N answers, whichever first
    var GUEST_WAIT_MS = 45000;      // guest gives the host this long to start
    var EXPIRY_MS = 6 * 60 * 60 * 1000;

    var st = {
        code: null,
        role: null,          // 'host' | 'guest'
        data: null,
        unsub: null,
        started: false,
        startedAt: 0,
        finished: false,
        myScore: null,
        myTotal: null,
        mySeconds: null,
        lastProgWrite: 0,
        lastProgSent: -1,
        timers: [],
        resultShown: false,
        guestWaitTimer: null
    };

    /* ---------------- small helpers ---------------- */

    function $(id) { return document.getElementById(id); }
    function uid() { return window.currentUserId || null; }
    function uname() {
        try { return localStorage.getItem('medStorm_username') || 'Player'; } catch (e) { return 'Player'; }
    }
    function toast(msg, type) {
        if (window.showToast) { try { window.showToast(msg, type || 'success'); return; } catch (e) { } }
        console.log('[challenge]', msg);
    }
    function ref(code) { return doc(window.db, COL, PREFIX + code); }
    function newCode() {
        var s = '';
        for (var i = 0; i < 6; i++) s += ALPHA[Math.floor(Math.random() * ALPHA.length)];
        return s;
    }
    function shareLink(code) {
        return location.origin + location.pathname + '?challenge=' + code;
    }
    function cleanKey(s) { return String(s).replace(/^\d+\.\s*/, ''); }
    function tsMs(v) {
        if (v == null) return null;
        if (typeof v === 'number') return v;
        if (typeof v.toMillis === 'function') return v.toMillis();
        if (typeof v.seconds === 'number') return v.seconds * 1000;
        return null;
    }
    function fmtDur(sec) {
        sec = Math.max(0, Math.round(sec || 0));
        var m = Math.floor(sec / 60), s = sec % 60;
        return m + ':' + String(s).padStart(2, '0');
    }
    function escapeHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function waitForUser(cb, tries) {
        tries = tries || 0;
        if (uid()) return cb();
        if (tries > 100) return;
        setTimeout(function () { waitForUser(cb, tries + 1); }, 150);
    }

    /* ---------------- question pool ---------------- */

    function moduleData(mod) {
        if (window.DB && window.DB[mod] && Object.keys(window.DB[mod]).length) return window.DB[mod];
        return null;
    }

    async function ensureModule(mod) {
        if (moduleData(mod)) return true;
        try {
            if (window.fetchSingleModuleFromDB) await window.fetchSingleModuleFromDB(mod);
        } catch (e) { console.warn('[challenge] module load failed', e); }
        return !!moduleData(mod);
    }

    function topicsFor(mod) {
        var d = moduleData(mod);
        var out = [];
        if (!d || Array.isArray(d)) return out;
        Object.keys(d).sort().forEach(function (k) {
            var v = d[k];
            if (Array.isArray(v)) {
                if (v.length) out.push({ value: k, label: cleanKey(k), count: v.length });
            } else if (v && typeof v === 'object') {
                Object.keys(v).sort().forEach(function (k2) {
                    var v2 = v[k2];
                    if (Array.isArray(v2) && v2.length) {
                        out.push({ value: k + '___' + k2, label: cleanKey(k) + ' • ' + cleanKey(k2), count: v2.length });
                    }
                });
            }
        });
        return out;
    }

    function poolFor(mod, topics) {
        var d = moduleData(mod);
        if (!d) return [];
        var all = function (arr) { return arr.filter(function (q) { return q && q.q; }); };
        if (Array.isArray(d)) return all(d);
        if (!topics || !topics.length) {
            return window.extractAllQuestions ? window.extractAllQuestions(d).filter(function (q) { return q && q.q; }) : [];
        }
        var out = [];
        topics.forEach(function (sel) {
            var parts = String(sel).split('___');
            var node = d;
            for (var i = 0; i < parts.length && node; i++) node = node[parts[i]];
            if (Array.isArray(node)) out = out.concat(all(node));
            else if (node && typeof node === 'object' && window.extractAllQuestions) {
                out = out.concat(window.extractAllQuestions(node).filter(function (q) { return q && q.q; }));
            }
        });
        return out;
    }

    function mulberry32(a) {
        return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            var t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    // Same seed + same pool on both phones => same questions, same order.
    function pickQuestions(pool, n, seed) {
        var a = pool.slice();
        var rnd = mulberry32(seed >>> 0);
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(rnd() * (i + 1));
            var tmp = a[i]; a[i] = a[j]; a[j] = tmp;
        }
        return a.slice(0, n);
    }

    /* ---------------- styles ---------------- */

    var CSS = [
        '#ch-entry{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;',
        'background:linear-gradient(135deg,rgba(59,130,246,.16),rgba(16,185,129,.10));',
        'border:1px solid rgba(59,130,246,.35);border-radius:16px;padding:14px 18px;margin:0 0 18px 0;}',
        '#ch-entry .ch-entry-txt{font-weight:700;font-size:.98rem;display:flex;align-items:center;gap:10px;}',
        '#ch-entry .ch-entry-sub{font-weight:500;font-size:.8rem;color:var(--text-gray);margin-top:3px;}',
        '#ch-entry .ch-entry-btns{display:flex;gap:8px;}',
        '.ch-btn{border:none;border-radius:10px;padding:9px 16px;font-weight:700;font-size:.85rem;cursor:pointer;',
        'font-family:inherit;background:var(--accent);color:#fff;transition:transform .12s ease,opacity .12s ease;}',
        '.ch-btn:active{transform:scale(.97);}',
        '.ch-btn.ghost{background:rgba(255,255,255,.08);color:var(--text-main,#fff);border:1px solid rgba(255,255,255,.16);}',
        '.ch-btn[disabled]{opacity:.5;cursor:not-allowed;}',
        '.ch-overlay{position:fixed;inset:0;background:rgba(0,0,0,.72);backdrop-filter:blur(4px);z-index:100000;',
        'display:none;align-items:center;justify-content:center;padding:16px;}',
        '.ch-overlay.active{display:flex;}',
        '.ch-modal{background:var(--bg-card,#1F2924);border:1px solid rgba(255,255,255,.10);border-radius:20px;',
        'width:100%;max-width:460px;max-height:90vh;overflow:auto;padding:22px;position:relative;color:var(--text-main,#fff);}',
        '.ch-modal h2{margin:0 0 4px 0;font-size:1.2rem;font-weight:800;}',
        '.ch-modal .ch-sub{color:var(--text-gray);font-size:.83rem;margin-bottom:16px;}',
        '.ch-x{position:absolute;top:12px;right:14px;background:none;border:none;color:var(--text-gray);font-size:1.5rem;cursor:pointer;line-height:1;}',
        '.ch-field{margin-bottom:14px;}',
        '.ch-field label{display:block;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:var(--text-gray);margin-bottom:6px;}',
        '.ch-field select,.ch-field input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.14);',
        'background:rgba(255,255,255,.05);color:var(--text-main,#fff);font-family:inherit;font-size:.9rem;outline:none;}',
        '.ch-chips{display:flex;gap:8px;flex-wrap:wrap;}',
        '.ch-chip{padding:8px 15px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);',
        'color:var(--text-main,#fff);font-weight:700;font-size:.85rem;cursor:pointer;font-family:inherit;}',
        '.ch-chip.on{background:var(--accent);border-color:var(--accent);color:#fff;}',
        '.ch-actions{display:flex;gap:10px;margin-top:18px;}',
        '.ch-actions .ch-btn{flex:1;padding:12px;}',
        '.ch-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:2rem;font-weight:800;letter-spacing:.28em;',
        'text-align:center;padding:16px 8px;border-radius:14px;background:rgba(59,130,246,.12);border:1px dashed rgba(59,130,246,.5);margin:6px 0 10px;}',
        '.ch-link{font-size:.74rem;word-break:break-all;color:var(--text-gray);background:rgba(255,255,255,.04);',
        'padding:9px 10px;border-radius:9px;margin-bottom:12px;user-select:all;}',
        '.ch-wait{display:flex;align-items:center;gap:10px;font-size:.86rem;color:var(--text-gray);margin-top:12px;}',
        '.ch-dot{width:9px;height:9px;border-radius:50%;background:var(--accent);animation:chPulse 1.2s infinite;}',
        '@keyframes chPulse{0%,100%{opacity:.25;transform:scale(.8);}50%{opacity:1;transform:scale(1.15);}}',
        '.ch-err{color:var(--primary-red,#ef4444);font-size:.83rem;font-weight:600;margin-top:10px;min-height:18px;}',
        '.ch-count{position:fixed;inset:0;z-index:100001;display:none;align-items:center;justify-content:center;',
        'background:rgba(0,0,0,.85);color:#fff;font-size:6rem;font-weight:900;letter-spacing:-2px;}',
        '.ch-count.active{display:flex;}',
        '#ch-bar{display:none;position:fixed;top:5px;left:0;right:0;z-index:9998;background:rgba(10,14,12,.94);',
        'border-bottom:1px solid rgba(255,255,255,.10);padding:6px 12px 7px;backdrop-filter:blur(6px);}',
        'body.ch-mode.focus-mode #ch-bar{display:block;}',
        'body.ch-mode #view-quiz{padding-top:44px;}',
        '#ch-bar .ch-row{display:flex;align-items:center;gap:8px;height:15px;}',
        '#ch-bar .ch-row + .ch-row{margin-top:3px;}',
        '#ch-bar .ch-who{font-size:.7rem;font-weight:800;width:76px;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-gray);}',
        '#ch-bar .ch-who.me{color:#10B981;}',
        '#ch-bar .ch-track{flex:1;height:6px;border-radius:4px;background:rgba(255,255,255,.10);overflow:hidden;}',
        '#ch-bar .ch-fill{height:100%;width:0%;border-radius:4px;background:#10B981;transition:width .35s ease;}',
        '#ch-bar .ch-fill.opp{background:#F59E0B;}',
        '#ch-bar .ch-num{font-size:.68rem;font-weight:700;color:var(--text-gray);width:44px;text-align:right;flex:none;}',
        '.ch-result{margin:0 auto 22px;max-width:420px;border-radius:16px;padding:16px 18px;text-align:center;',
        'border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.04);}',
        '.ch-result .ch-win{font-size:1.15rem;font-weight:800;margin-bottom:8px;}',
        '.ch-result .ch-score-row{display:flex;justify-content:space-between;gap:10px;font-size:.85rem;color:var(--text-gray);padding:5px 0;}',
        '.ch-result .ch-score-row b{color:var(--text-main,#fff);}',
        '.ch-result .ch-note{font-size:.78rem;color:var(--text-gray);margin-top:8px;}'
    ].join('');

    /* ---------------- UI scaffolding ---------------- */

    function injectUI() {
        if ($('ch-style')) return;
        var style = document.createElement('style');
        style.id = 'ch-style';
        style.textContent = CSS;
        document.head.appendChild(style);

        var overlay = document.createElement('div');
        overlay.className = 'ch-overlay';
        overlay.id = 'ch-overlay';
        overlay.innerHTML = '<div class="ch-modal"><button class="ch-x" id="ch-x" type="button" aria-label="Close">&times;</button><div id="ch-body"></div></div>';
        document.body.appendChild(overlay);
        overlay.addEventListener('click', function (e) { if (e.target === overlay) closeModal(); });
        $('ch-x').addEventListener('click', closeModal);

        var count = document.createElement('div');
        count.className = 'ch-count';
        count.id = 'ch-count';
        document.body.appendChild(count);

        var bar = document.createElement('div');
        bar.id = 'ch-bar';
        bar.innerHTML =
            '<div class="ch-row"><span class="ch-who me" id="ch-me-name">You</span>' +
            '<span class="ch-track"><span class="ch-fill" id="ch-me-fill"></span></span>' +
            '<span class="ch-num" id="ch-me-num">0/0</span></div>' +
            '<div class="ch-row"><span class="ch-who" id="ch-opp-name">Friend</span>' +
            '<span class="ch-track"><span class="ch-fill opp" id="ch-opp-fill"></span></span>' +
            '<span class="ch-num" id="ch-opp-num">0/0</span></div>';
        document.body.appendChild(bar);
    }

    function injectEntry() {
        var dash = $('view-dashboard');
        if (!dash || $('ch-entry')) return;
        var box = document.createElement('div');
        box.id = 'ch-entry';
        box.innerHTML =
            '<div><div class="ch-entry-txt">⚔️ Challenge a friend</div>' +
            '<div class="ch-entry-sub">Same exam, same questions, live. First to finish wins.</div></div>' +
            '<div class="ch-entry-btns">' +
            '<button class="ch-btn" id="ch-entry-create" type="button">Create</button>' +
            '<button class="ch-btn ghost" id="ch-entry-join" type="button">Join with code</button>' +
            '</div>';
        var grid = $('module-grid');
        if (grid && grid.parentNode === dash) dash.insertBefore(box, grid);
        else dash.insertBefore(box, dash.firstChild);
        $('ch-entry-create').addEventListener('click', function () { openModal('create'); });
        $('ch-entry-join').addEventListener('click', function () { openModal('join'); });
    }

    function openModal(screen) {
        injectUI();
        if (!uid()) { toast('Sign in first, then challenge a friend.', 'error'); return; }
        $('ch-overlay').classList.add('active');
        renderScreen(screen);
    }

    function closeModal() {
        var o = $('ch-overlay');
        if (o) o.classList.remove('active');
    }

    function body() { return $('ch-body'); }

    /* ---------------- screens ---------------- */

    function renderScreen(screen, extra) {
        if (screen === 'create') return screenCreate();
        if (screen === 'join') return screenJoin(extra);
        if (screen === 'waiting') return screenWaiting();
        if (screen === 'joining') return screenJoining();
        if (screen === 'home') return screenHome();
    }

    function screenHome() {
        body().innerHTML =
            '<h2>⚔️ Challenge a friend</h2><div class="ch-sub">Pick a subject, send the code, race the same exam.</div>' +
            '<div class="ch-actions"><button class="ch-btn" id="ch-go-create" type="button">Create a challenge</button></div>' +
            '<div class="ch-actions"><button class="ch-btn ghost" id="ch-go-join" type="button">Join with a code</button></div>';
        $('ch-go-create').addEventListener('click', function () { renderScreen('create'); });
        $('ch-go-join').addEventListener('click', function () { renderScreen('join'); });
    }

    function yearModules() {
        var y = '1';
        try { y = localStorage.getItem('medStorm_year') || '1'; } catch (e) { }
        if (y === '2') return ['Endocrine', 'Genital', 'Urinary', 'EGU', 'GIT', 'CNS', 'Communication Step 2', 'Professionalism'];
        if (y === '3') return ['ID1', 'ID2'];
        return ['Terminology', 'Foundation', 'Blood', 'MSK', 'CVS', 'Communication Step 1'];
    }

    function screenCreate() {
        var mods = yearModules().filter(function (m) {
            try { return !window.checkModuleAccess || window.checkModuleAccess(m); } catch (e) { return true; }
        });
        var opts = mods.map(function (m) { return '<option value="' + escapeHtml(m) + '">' + escapeHtml(m) + '</option>'; }).join('');
        body().innerHTML =
            '<h2>New challenge</h2><div class="ch-sub">Your friend gets the same questions in the same order.</div>' +
            '<div class="ch-field"><label>Subject</label><select id="ch-mod">' + opts + '</select></div>' +
            '<div class="ch-field"><label>What is in it</label><select id="ch-topic"><option value="">Everything in the subject</option></select></div>' +
            '<div class="ch-field"><label>Questions</label><div class="ch-chips" id="ch-counts">' +
            [5, 10, 15, 20, 25, 30].map(function (n, i) {
                return '<button class="ch-chip' + (i === 3 ? ' on' : '') + '" data-n="' + n + '" type="button">' + n + '</button>';
            }).join('') + '</div></div>' +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div class="ch-actions"><button class="ch-btn" id="ch-create-go" type="button">Create &amp; get code</button></div>';

        var modSel = $('ch-mod'), topicSel = $('ch-topic');
        var chosen = 20;

        function fillTopics() {
            var mod = modSel.value;
            var list = topicsFor(mod);
            topicSel.innerHTML = '<option value="">Everything in the subject</option>' +
                list.map(function (t) {
                    return '<option value="' + escapeHtml(t.value) + '">' + escapeHtml(t.label) + ' (' + t.count + ')</option>';
                }).join('');
            topicSel.disabled = !list.length;
        }

        modSel.addEventListener('change', async function () {
            topicSel.innerHTML = '<option>Loading…</option>';
            await ensureModule(modSel.value);
            fillTopics();
        });

        $('ch-counts').addEventListener('click', function (e) {
            var b = e.target.closest('.ch-chip');
            if (!b) return;
            Array.prototype.forEach.call($('ch-counts').children, function (c) { c.classList.remove('on'); });
            b.classList.add('on');
            chosen = parseInt(b.dataset.n, 10);
        });

        $('ch-create-go').addEventListener('click', async function () {
            var btn = this;
            var mod = modSel.value;
            var topics = topicSel.value ? [topicSel.value] : [];
            btn.disabled = true; btn.textContent = 'Creating…';
            $('ch-err').textContent = '';
            try {
                if (!(await ensureModule(mod))) throw new Error('Could not load ' + mod + ' questions.');
                var pool = poolFor(mod, topics);
                if (pool.length < 3) throw new Error('Not enough questions in that selection.');
                await createChallenge(mod, topics, Math.min(chosen, pool.length), pool.length);
            } catch (e) {
                console.warn('[challenge] create failed', e);
                $('ch-err').textContent = (e && e.message) || 'Could not create the challenge.';
                btn.disabled = false; btn.textContent = 'Create & get code';
            }
        });

        ensureModule(modSel.value).then(fillTopics);
    }

    function screenJoin(prefill) {
        body().innerHTML =
            '<h2>Join a challenge</h2><div class="ch-sub">Type the 6-character code your friend sent you.</div>' +
            '<div class="ch-field"><label>Code</label><input id="ch-code-in" maxlength="8" placeholder="ABC123" autocomplete="off" spellcheck="false" value="' + escapeHtml(prefill || '') + '"></div>' +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div class="ch-actions"><button class="ch-btn" id="ch-join-go" type="button">Join</button></div>';
        var input = $('ch-code-in');
        input.style.textTransform = 'uppercase';
        input.style.letterSpacing = '.2em';
        input.style.fontWeight = '800';
        input.style.textAlign = 'center';
        input.style.fontSize = '1.1rem';
        input.focus();
        $('ch-join-go').addEventListener('click', function () { doJoin(input.value); });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') doJoin(input.value); });
    }

    function screenWaiting() {
        var d = st.data || {};
        body().innerHTML =
            '<h2>Challenge created</h2><div class="ch-sub">Send this to your friend. The race starts as soon as they join.</div>' +
            '<div class="ch-code" id="ch-code-out">' + escapeHtml(st.code) + '</div>' +
            '<div class="ch-link">' + escapeHtml(shareLink(st.code)) + '</div>' +
            '<div class="ch-actions" style="margin-top:0;">' +
            '<button class="ch-btn ghost" id="ch-copy-code" type="button">Copy code</button>' +
            '<button class="ch-btn" id="ch-copy-link" type="button">Copy link</button></div>' +
            '<div class="ch-wait"><span class="ch-dot"></span><span id="ch-wait-txt">Waiting for your friend to join…</span></div>' +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div class="ch-actions"><button class="ch-btn ghost" id="ch-cancel" type="button">Cancel challenge</button></div>';

        $('ch-copy-code').addEventListener('click', function () { copyText(st.code, 'Code copied'); });
        $('ch-copy-link').addEventListener('click', function () { copyText(shareLink(st.code), 'Link copied'); });
        $('ch-cancel').addEventListener('click', cancelChallenge);
    }

    function screenJoining() {
        var d = st.data || {};
        body().innerHTML =
            '<h2>You are in</h2><div class="ch-sub">' + escapeHtml(d.hostName || 'Your friend') + ' vs you</div>' +
            '<div class="ch-field"><label>Subject</label><div style="font-weight:700;">' + escapeHtml(d.module || '') +
            ' · ' + (d.count || 0) + ' questions</div></div>' +
            '<div class="ch-wait"><span class="ch-dot"></span><span id="ch-wait-txt">Waiting for the host to start…</span></div>' +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div class="ch-actions" id="ch-join-actions" style="display:none;">' +
            '<button class="ch-btn" id="ch-start-alone" type="button">Start anyway</button></div>';
        if (st.guestWaitTimer) clearTimeout(st.guestWaitTimer);
        st.guestWaitTimer = setTimeout(function () {
            var a = $('ch-join-actions');
            if (a) a.style.display = 'flex';
        }, GUEST_WAIT_MS);
        var sa = $('ch-start-alone');
        if (sa) sa.addEventListener('click', startAlone);
    }

    function copyText(text, okMsg) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, function () { fallbackCopy(text, okMsg); });
                return;
            }
        } catch (e) { }
        fallbackCopy(text, okMsg);
    }
    function fallbackCopy(text, okMsg) {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); toast(okMsg); } catch (e) { toast(text); }
        ta.remove();
    }

    /* ---------------- creating / joining ---------------- */

    async function createChallenge(mod, topics, count, poolSize) {
        var code = newCode();
        var seed = Math.floor(Math.random() * 2147483000);
        var data = {
            v: 1,
            code: code,
            hostUid: uid(),
            hostName: uname(),
            guestUid: null,
            guestName: null,
            module: mod,
            topics: topics || [],
            count: count,
            poolSize: poolSize || count,
            seed: seed,
            createdAt: Date.now(),
            status: 'open',
            startAt: null,
            hostProg: 0, guestProg: 0,
            hostDone: false, guestDone: false,
            hostScore: null, guestScore: null,
            hostTotal: null, guestTotal: null,
            hostSeconds: null, guestSeconds: null,
            hostFinishedAt: null, guestFinishedAt: null
        };
        await setDoc(ref(code), data);
        st.code = code; st.role = 'host'; st.data = data;
        st.started = false; st.finished = false; st.resultShown = false;
        try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'host', at: Date.now() })); } catch (e) { }
        listen(code);
        renderScreen('waiting');
    }

    async function doJoin(rawCode) {
        var code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        var err = $('ch-err');
        if (err) err.textContent = '';
        if (code.length !== 6) { if (err) err.textContent = 'The code is 6 characters.'; return; }
        var btn = $('ch-join-go');
        if (btn) { btn.disabled = true; btn.textContent = 'Joining…'; }
        try {
            var snap = await getDoc(ref(code));
            if (!snap.exists()) throw new Error('No challenge with that code. Check it and try again.');
            var d = snap.data();
            if (d.hostUid === uid()) throw new Error('That is your own challenge — send the code to your friend.');
            if (d.status === 'done') throw new Error('That challenge has already finished.');
            if (d.guestUid && d.guestUid !== uid()) throw new Error('Two players are already in this challenge.');
            if (d.createdAt && Date.now() - d.createdAt > EXPIRY_MS) throw new Error('That challenge has expired.');

            await updateDoc(ref(code), {
                guestUid: uid(),
                guestName: uname(),
                guestJoinedAt: serverTimestamp(),
                status: 'live'
            });
            st.code = code; st.role = 'guest'; st.data = d;
            st.started = false; st.finished = false; st.resultShown = false;
            try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'guest', at: Date.now() })); } catch (e) { }
            listen(code);
            renderScreen('joining');
        } catch (e) {
            console.warn('[challenge] join failed', e);
            if (err) err.textContent = (e && e.message) || 'Could not join that challenge.';
            if (btn) { btn.disabled = false; btn.textContent = 'Join'; }
        }
    }

    async function startAlone() {
        // The host is not answering: let the guest start on their own.
        try {
            var startAt = Date.now() + 3000;
            await updateDoc(ref(st.code), { startAt: startAt, status: 'live' });
            if (st.data) st.data.startAt = startAt;
            beginCountdown(startAt);
        } catch (e) { toast('Could not start', 'error'); }
    }

    async function cancelChallenge() {
        var code = st.code;
        stopListening();
        try { await deleteDoc(ref(code)); } catch (e) { }
        try { localStorage.removeItem('medStorm_ch_active'); } catch (e) { }
        st.code = null; st.role = null; st.data = null; st.started = false; st.finished = false;
        closeModal();
        toast('Challenge cancelled');
    }

    /* ---------------- live doc ---------------- */

    function listen(code) {
        stopListening();
        st.unsub = onSnapshot(ref(code), function (snap) {
            if (!snap.exists()) return;
            st.data = snap.data();
            onDocUpdate();
        }, function (e) { console.warn('[challenge] listen error', e); });
    }

    function stopListening() {
        if (st.unsub) { try { st.unsub(); } catch (e) { } st.unsub = null; }
    }

    function onDocUpdate() {
        var d = st.data;
        if (!d) return;

        if (st.role === 'host' && !st.started) {
            if (d.guestUid && !d.startAt) {
                var startAt = Date.now() + START_DELAY_MS;
                updateDoc(ref(st.code), { startAt: startAt, status: 'live' }).catch(function () { });
                if (st.data) st.data.startAt = startAt;
                beginCountdown(startAt);
            } else if (d.startAt && Date.now() >= d.startAt) {
                beginCountdown(d.startAt);
            } else if (d.guestUid && d.startAt) {
                beginCountdown(d.startAt);
            }
        }

        if (st.role === 'guest' && !st.started && d.startAt) {
            beginCountdown(d.startAt);
        }

        if (st.role === 'host' && !st.started && d.guestUid && !st.joinToast) {
            st.joinToast = true;
            toast((d.guestName || 'Your friend') + ' joined — starting…');
        }

        if (st.started) {
            renderBar();
            var oppDone = st.role === 'host' ? d.guestDone : d.hostDone;
            var oppNm = st.role === 'host' ? (d.guestName || 'Your friend') : (d.hostName || 'Your friend');
            if (oppDone && !st.finished && !st.oppDoneToast) {
                st.oppDoneToast = true;
                toast(oppNm + ' finished — finish yours to see the result.', 'info');
            }
            if (st.finished) renderResult();
        }
    }

    /* ---------------- countdown + start ---------------- */

    function beginCountdown(startAt) {
        if (st.started || st.counting) return;
        st.counting = true;
        var box = $('ch-count');
        if (!box) return;
        closeModal();
        box.classList.add('active');
        var tick = function () {
            var left = startAt - Date.now();
            if (left <= 0) {
                box.classList.remove('active');
                st.counting = false;
                startExam();
                return;
            }
            box.textContent = String(Math.ceil(left / 1000));
        };
        tick();
        var iv = setInterval(tick, 100);
        st.timers.push(iv);
    }

    async function startExam() {
        if (st.started) return;
        var d = st.data;
        if (!d) return;
        var mod = d.module;
        if (!(await ensureModule(mod))) {
            toast('Could not load the questions for this challenge.', 'error');
            return;
        }
        var pool = poolFor(mod, d.topics);
        if (!pool.length) { toast('No questions available for this challenge.', 'error'); return; }
        var n = Math.min(d.count || pool.length, pool.length);
        var qs = pickQuestions(pool, n, d.seed || 1);

        st.started = true;
        st.startedAt = Date.now();
        st.finished = false;
        st.resultShown = false;
        st.lastProgWrite = 0;
        st.lastProgSent = -1;

        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S) return;

        S.module = mod;
        S.mode = 'normal';
        S.quizMode = 'exam';
        S.selectedSubtopics = (d.topics || []).slice();
        S.settings = { count: qs.length, time: 0 };
        S.examId = null;
        S.resumingId = null;
        S.isSinglePreview = false;
        S.isChallenge = true;
        S.queue = qs;
        S.answers = new Array(qs.length).fill(null);
        S.questionTimes = new Array(qs.length).fill(0);
        S.examTimeLeft = 0;
        S.index = 0; S.score = 0; S.reviewing = false;
        S.flags = []; S.eliminated = {};
        S.drawings = {}; S.highlights = {};

        document.body.removeAttribute('data-mode');
        document.body.classList.add('focus-mode', 'ch-mode');
        document.querySelectorAll('.view-section').forEach(function (el) { el.classList.remove('active'); el.style.display = 'none'; });
        var quizView = $('view-quiz');
        if (quizView) { quizView.style.display = 'flex'; quizView.classList.add('active'); }
        try { if (window.clearQuizCanvas) window.clearQuizCanvas(); } catch (e) { }
        if (window.startSession) window.startSession();
        if (window.loadQuestion) window.loadQuestion();

        renderBar();
        var res = $('ch-result');
        if (res) res.remove();
    }

    /* ---------------- progress ---------------- */

    function myAnswered() {
        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S || !Array.isArray(S.answers)) return 0;
        return S.answers.filter(function (a) { return a !== null && a !== -1; }).length;
    }

    function renderBar() {
        var d = st.data || {};
        var total = st.myTotal || d.count || 0;
        var mine = st.finished ? (st.myTotal || total) : myAnswered();
        var theirs = st.role === 'host' ? (d.guestProg || 0) : (d.hostProg || 0);
        var oppName = st.role === 'host' ? (d.guestName || 'Friend') : (d.hostName || 'Friend');

        var meName = $('ch-me-name'); if (meName) meName.textContent = 'You';
        var oppEl = $('ch-opp-name'); if (oppEl) oppEl.textContent = oppName;
        var pct = function (v) { return total ? Math.min(100, Math.round((v / total) * 100)) : 0; };
        var f1 = $('ch-me-fill'); if (f1) f1.style.width = pct(mine) + '%';
        var f2 = $('ch-opp-fill'); if (f2) f2.style.width = pct(theirs) + '%';
        var n1 = $('ch-me-num'); if (n1) n1.textContent = mine + '/' + total;
        var n2 = $('ch-opp-num'); if (n2) n2.textContent = theirs + '/' + total;
    }

    function trackProgress() {
        if (!st.started || st.finished || !st.code) return;
        var answered = myAnswered();
        renderBar();
        var now = Date.now();
        if (answered === st.lastProgSent) return;
        if (answered - st.lastProgSent >= PROG_STEP || now - st.lastProgWrite > PROG_MIN_MS) {
            writeProgress(answered);
        }
    }

    function writeProgress(answered) {
        st.lastProgSent = answered;
        st.lastProgWrite = Date.now();
        var patch = {};
        patch[st.role === 'host' ? 'hostProg' : 'guestProg'] = answered;
        updateDoc(ref(st.code), patch).catch(function () { });
    }

    /* ---------------- finishing ---------------- */

    async function submitResult(score, total, seconds) {
        st.finished = true;
        st.myScore = score;
        st.myTotal = total;
        st.mySeconds = seconds;
        var patch = {};
        if (st.role === 'host') {
            patch.hostDone = true; patch.hostScore = score; patch.hostTotal = total;
            patch.hostSeconds = Math.round(seconds || 0); patch.hostProg = total;
            patch.hostFinishedAt = serverTimestamp();
        } else {
            patch.guestDone = true; patch.guestScore = score; patch.guestTotal = total;
            patch.guestSeconds = Math.round(seconds || 0); patch.guestProg = total;
            patch.guestFinishedAt = serverTimestamp();
        }
        if (st.data) {
            Object.keys(patch).forEach(function (k) { if (k.indexOf('FinishedAt') === -1) st.data[k] = patch[k]; });
        }
        try { await updateDoc(ref(st.code), patch); } catch (e) { console.warn('[challenge] finish write failed', e); }
        renderBar();
        setTimeout(renderResult, 600);
    }

    function winnerOf(d) {
        var h = tsMs(d.hostFinishedAt), g = tsMs(d.guestFinishedAt);
        var hd = !!d.hostDone, gd = !!d.guestDone;
        if (hd && gd && h && g) {
            if (h < g) return 'host';
            if (g < h) return 'guest';
            return 'draw';
        }
        if (hd && !gd) return 'host';
        if (gd && !hd) return 'guest';
        return null;
    }

    function renderResult() {
        var d = st.data;
        if (!d) return;
        var hostDone = !!d.hostDone || (st.role === 'host' && st.finished);
        var guestDone = !!d.guestDone || (st.role === 'guest' && st.finished);
        var w = winnerOf(d);

        var res = $('ch-result');
        var resultsView = $('view-results');
        if (!resultsView) return;
        if (!res) {
            res = document.createElement('div');
            res.id = 'ch-result';
            res.className = 'ch-result';
            var anchor = resultsView.querySelector('.results-container');
            if (anchor) anchor.insertBefore(res, anchor.querySelector('.score-ring') || anchor.firstChild);
            else resultsView.appendChild(res);
        }

        var oppName = st.role === 'host' ? (d.guestName || 'Friend') : (d.hostName || 'Friend');
        var myName = uname();
        var myScore = st.role === 'host' ? d.hostScore : d.guestScore;
        var oppScore = st.role === 'host' ? d.guestScore : d.hostScore;
        var myTotal = st.role === 'host' ? d.hostTotal : d.guestTotal;
        var oppTotal = st.role === 'host' ? d.guestTotal : d.hostTotal;
        var mySec = st.role === 'host' ? d.hostSeconds : d.guestSeconds;
        var oppSec = st.role === 'host' ? d.guestSeconds : d.hostSeconds;
        if (myScore == null && st.finished) myScore = st.myScore;
        if (myTotal == null && st.finished) myTotal = st.myTotal;

        var head;
        if (!w) {
            head = '⏳ ' + escapeHtml(oppName) + ' is still solving…';
        } else if (w === 'draw') {
            head = '🤝 It is a draw';
        } else {
            var mineWon = (w === st.role);
            head = mineWon ? '🏆 You win!' : ('🏆 ' + escapeHtml(oppName) + ' wins');
        }

        var rows = '';
        rows += '<div class="ch-score-row"><span>' + escapeHtml(myName) + ' (you)</span><b>' +
            (myScore == null ? '—' : myScore) + '/' + (myTotal == null ? '—' : myTotal) +
            (mySec != null ? ' · ' + fmtDur(mySec) : '') + '</b></div>';
        rows += '<div class="ch-score-row"><span>' + escapeHtml(oppName) + '</span><b>' +
            (oppScore == null ? 'still solving' : (oppScore + '/' + (oppTotal == null ? '—' : oppTotal))) +
            (oppSec != null ? ' · ' + fmtDur(oppSec) : '') + '</b></div>';

        var note = w ? 'First to finish wins.' : 'Your result is in — waiting for the other side.';
        res.innerHTML = '<div class="ch-win">' + head + '</div>' + rows + '<div class="ch-note">' + note + '</div>';

        if (!st.resultShown && w) {
            st.resultShown = true;
            if (w === st.role && window.confetti) { try { confetti({ particleCount: 120, spread: 80, origin: { y: .5 } }); } catch (e) { } }
        }
        var bar = $('ch-bar');
        if (bar) bar.style.display = 'none';
    }

    /* ---------------- hooks into the site ---------------- */

    function hook() {
        if (window.__chHooked) return;
        window.__chHooked = true;

        var origFinish = window.finishQuiz;
        if (typeof origFinish === 'function') {
            window.finishQuiz = function () {
                var S = window._getInternalSession ? window._getInternalSession() : null;
                var mine = !!(st.started && !st.finished && S && S.isChallenge && !S.reviewing);
                var r = origFinish.apply(this, arguments);
                if (mine) {
                    var secs = st.startedAt ? (Date.now() - st.startedAt) / 1000 : 0;
                    submitResult(S.score, S.queue.length, secs);
                }
                return r;
            };
        }

        var origAnswer = window.handleAnswer;
        if (typeof origAnswer === 'function') {
            window.handleAnswer = function () {
                var r = origAnswer.apply(this, arguments);
                try { trackProgress(); } catch (e) { }
                return r;
            };
        }

        var origExit = window.exitQuiz;
        if (typeof origExit === 'function') {
            window.exitQuiz = function () {
                var bar = $('ch-bar');
                if (bar) bar.style.display = 'none';
                document.body.classList.remove('ch-mode');
                return origExit.apply(this, arguments);
            };
        }

        var origSwitch = window.switchMode;
        if (typeof origSwitch === 'function') {
            window.switchMode = function () {
                var bar = $('ch-bar');
                if (bar) bar.style.display = 'none';
                document.body.classList.remove('ch-mode');
                return origSwitch.apply(this, arguments);
            };
        }
    }

    /* ---------------- deep link + boot ---------------- */

    function handleDeepLink() {
        var code = null;
        try {
            var p = new URLSearchParams(location.search);
            code = p.get('challenge');
        } catch (e) { }
        if (!code) return;
        code = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (code.length !== 6) return;
        waitForUser(function () {
            if (st.started) return;
            openModal('join', code);
            var input = $('ch-code-in');
            if (input) { input.value = code; input.focus(); }
        });
    }

    function restoreActive() {
        var raw = null;
        try { raw = localStorage.getItem('medStorm_ch_active'); } catch (e) { }
        if (!raw) return;
        var info = null;
        try { info = JSON.parse(raw); } catch (e) { }
        if (!info || !info.code) return;
        if (Date.now() - (info.at || 0) > EXPIRY_MS) { try { localStorage.removeItem('medStorm_ch_active'); } catch (e) { } return; }
        waitForUser(async function () {
            if (st.started) return;
            try {
                var snap = await getDoc(ref(info.code));
                if (!snap.exists()) { localStorage.removeItem('medStorm_ch_active'); return; }
                var d = snap.data();
                if (d.status === 'done') { localStorage.removeItem('medStorm_ch_active'); return; }
                if (d.hostUid !== uid() && d.guestUid !== uid()) return;
                st.code = info.code;
                st.role = (d.hostUid === uid()) ? 'host' : 'guest';
                st.data = d;
                listen(info.code);
                if (st.role === 'host' && !d.guestUid) { openModal('waiting'); }
                else if (st.role === 'guest') { openModal('joining'); }
                else if (d.startAt) { beginCountdown(d.startAt); }
            } catch (e) { }
        });
    }

    function boot() {
        injectUI();
        hook();
        var tries = 0;
        var iv = setInterval(function () {
            tries++;
            injectEntry();
            if ($('module-grid') || tries > 40) clearInterval(iv);
        }, 250);
        handleDeepLink();
        setTimeout(restoreActive, 1200);
    }

    window.__chOpenCreate = function () { openModal('create'); };
    window.__chOpenJoin = function () { openModal('join'); };
    window.__chState = st;

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
