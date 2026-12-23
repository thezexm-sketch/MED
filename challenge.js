/* =====================================================================
   Online challenge — asamcqs test build (Dec 2026)
   Two players, same exam, first to finish wins.

   Storage, chosen for the lowest possible Firestore cost: every player
   may only write their own users/<uid> document, and any signed-in user
   may read another user's document. So a challenge lives in the host's
   own document (field "challenge") and the guest's join lives in the
   guest's own document (field "challengeGuest"). No new collection and
   no rules change are needed, and nothing is written per answer.

   Per challenge: host = 1 write to open + 1 write at the finish, guest =
   1 write to join + 1 write at the finish; reads = the guest reads the
   host document once to join, each side reads the other once at the end.
   ===================================================================== */
import {
    doc, getDoc, getDocs, setDoc, updateDoc, collection, query, where, limit, deleteField, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

(function () {
    'use strict';

    var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var START_DELAY_MS = 4000;      // countdown once the two sides are matched
    var JOIN_POLL_MS = 4000;        // host waits for the guest this way
    var JOIN_WAIT_MS = 10 * 60 * 1000;
    var FINISH_POLL_MS = 5000;      // after finishing, wait this long for the other side
    var FINISH_POLL_TRIES = 4;
    var EXPIRY_MS = 6 * 60 * 60 * 1000;

    var st = {
        code: null,
        role: null,            // 'host' | 'guest'
        cfg: null,             // { module, topics, count, seed, hostUid, hostName, guestUid, guestName }
        opp: null,             // opponent's finished result when known
        started: false,
        startedAt: 0,
        finished: false,
        myScore: null,
        myTotal: null,
        mySeconds: null,
        timers: [],
        counting: false,
        resultShown: false,
        joinTimer: null,
        finishTimer: null
    };

    /* ---------------- helpers ---------------- */

    function $(id) { return document.getElementById(id); }
    function uid() { return window.currentUserId || null; }
    function uname() {
        try { return localStorage.getItem('medStorm_username') || 'Player'; } catch (e) { return 'Player'; }
    }
    function toast(msg, type) {
        if (window.showToast) { try { window.showToast(msg, type || 'success'); return; } catch (e) { } }
        console.log('[challenge]', msg);
    }
    function userRef(id) { return doc(window.db, 'users', id); }
    function newCode() {
        var s = '';
        for (var i = 0; i < 6; i++) s += ALPHA[Math.floor(Math.random() * ALPHA.length)];
        return s;
    }
    function shareLink(code) { return location.origin + location.pathname + '?challenge=' + code; }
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
        return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    }
    function esc(s) {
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
    function errText(e) {
        var c = e && e.code ? String(e.code) : '';
        if (c.indexOf('permission') > -1) return 'This needs you signed in. Sign in, then try again.';
        if (c.indexOf('unavailable') > -1 || c.indexOf('network') > -1) return 'No connection — check your internet and try again.';
        return (e && e.message) || 'Something went wrong.';
    }

    /* ---------------- challenge-only solved set ---------------- */

    // Small stable key for a question: its Firestore id when it has one, else a
    // short hash of the text, so the stored list stays tiny.
    function hash32(str) {
        var h = 2166136261;
        for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
        return (h >>> 0).toString(36);
    }
    function keyOf(q) {
        if (!q) return '';
        if (q.id) return String(q.id);
        return 'h' + hash32(String(q.q || ''));
    }

    var SOLVED_CAP = 800;   // per module, oldest dropped first

    async function loadSolvedSet(mod) {
        st.solvedMod = mod;
        st.solved = null;
        try {
            var snap = await getDoc(userRef(uid()));
            var d = snap.exists() ? snap.data() : {};
            var map = d.challengeSolved || {};
            var arr = Array.isArray(map[mod]) ? map[mod] : [];
            st.solved = new Set(arr.map(String));
            st.solvedArr = arr.map(String);
        } catch (e) { st.solved = new Set(); st.solvedArr = []; }
        return st.solved;
    }

    function inSolved(q) {
        if (!st.solved || !st.solved.size) return false;
        return st.solved.has(keyOf(q));
    }

    /* ---------------- question pool ---------------- */

    function moduleData(mod) {
        if (window.DB && window.DB[mod] && Object.keys(window.DB[mod]).length) return window.DB[mod];
        return null;
    }
    async function ensureModule(mod) {
        if (moduleData(mod)) return true;
        try { if (window.fetchSingleModuleFromDB) await window.fetchSingleModuleFromDB(mod); } catch (e) { }
        return !!moduleData(mod);
    }
    function topicsFor(mod) {
        var d = moduleData(mod), out = [];
        if (!d || Array.isArray(d)) return out;
        Object.keys(d).sort().forEach(function (k) {
            var v = d[k];
            if (Array.isArray(v)) {
                if (v.length) out.push({ value: k, label: cleanKey(k), count: v.length });
            } else if (v && typeof v === 'object') {
                Object.keys(v).sort().forEach(function (k2) {
                    var v2 = v[k2];
                    if (Array.isArray(v2) && v2.length) out.push({ value: k + '___' + k2, label: cleanKey(k) + ' • ' + cleanKey(k2), count: v2.length });
                });
            }
        });
        return out;
    }
    function poolFor(mod, topics, skipSolved) {
        var d = moduleData(mod);
        if (!d) return [];
        var ok = function (q) { return q && q.q && !(skipSolved && inSolved(q)); };
        if (Array.isArray(d)) return d.filter(ok);
        if (!topics || !topics.length) {
            return window.extractAllQuestions ? window.extractAllQuestions(d).filter(ok) : [];
        }
        var out = [];
        topics.forEach(function (sel) {
            var parts = String(sel).split('___');
            var node = d;
            for (var i = 0; i < parts.length && node; i++) node = node[parts[i]];
            if (Array.isArray(node)) out = out.concat(node.filter(ok));
            else if (node && typeof node === 'object' && window.extractAllQuestions) {
                out = out.concat(window.extractAllQuestions(node).filter(ok));
            }
        });
        return out;
    }
    // Turn the host's stored keys back into the same questions, in the same order.
    function resolveKeys(mod, c) {
        var pool = poolFor(mod, c.topics);
        var byKey = {};
        pool.forEach(function (q) { if (q && q.q) byKey[String(q.id || q.q)] = q; });
        var out = [];
        if (c.keys && c.keys.length) {
            c.keys.forEach(function (k) { var q = byKey[String(k)]; if (q) out.push(q); });
        }
        if (!out.length) {
            var n = Math.min(c.count || pool.length, pool.length);
            out = pickQuestions(pool, n, c.seed || 1);
        }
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
    // Same seed and same pool on both phones => same questions in the same order.
    // The pool is sorted by a stable key first, because two devices can hold the
    // same module in a different key order (fresh fetch vs browser cache).
    function pickQuestions(pool, n, seed) {
        var a = pool.slice().sort(function (x, y) {
            var kx = String((x && x.q) || '');
            var ky = String((y && y.q) || '');
            return kx < ky ? -1 : (kx > ky ? 1 : 0);
        });
        var rnd = mulberry32(seed >>> 0);
        for (var i = a.length - 1; i > 0; i--) {
            var j = Math.floor(rnd() * (i + 1));
            var t = a[i]; a[i] = a[j]; a[j] = t;
        }
        return a.slice(0, n);
    }

    /* ---------------- styles ---------------- */

    var CSS = [
        '#ch-entry{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;',
        'background:linear-gradient(135deg,rgba(59,130,246,.16),rgba(16,185,129,.10));',
        'border:1px solid rgba(59,130,246,.35);border-radius:16px;padding:14px 18px;margin:0 0 18px 0;}',
        '#ch-entry .ch-entry-txt{font-weight:700;font-size:.98rem;}',
        '#ch-entry .ch-entry-sub{font-weight:500;font-size:.8rem;color:var(--text-gray);margin-top:3px;}',
        '#ch-entry .ch-entry-btns{display:flex;gap:8px;}',
        '.ch-btn{border:none;border-radius:10px;padding:9px 16px;font-weight:700;font-size:.85rem;cursor:pointer;',
        'font-family:inherit;background:var(--accent);color:#fff;transition:transform .12s ease,opacity .12s ease;}',
        '.ch-btn:active{transform:scale(.97);}',
        '.ch-btn.ghost{background:rgba(255,255,255,.08);color:var(--text-main,#fff);border:1px solid rgba(255,255,255,.16);}',
        '.ch-btn[disabled]{opacity:.5;cursor:not-allowed;}',
        '.ch-overlay{position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:100000;display:none;',
        'align-items:center;justify-content:center;padding:16px;}',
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
        'background:rgba(0,0,0,.85);color:#fff;font-size:6rem;font-weight:900;}',
        '.ch-count.active{display:flex;}',
        '#ch-bar{display:none;position:fixed;top:5px;left:0;right:0;z-index:9998;background:rgba(10,14,12,.94);',
        'border-bottom:1px solid rgba(255,255,255,.10);padding:7px 12px;backdrop-filter:blur(6px);}',
        'body.ch-mode.focus-mode #ch-bar{display:flex;align-items:center;gap:10px;}',
        'body.ch-mode #view-quiz{padding-top:44px;}',
        '#ch-bar .ch-badge{font-size:.72rem;font-weight:800;color:#F59E0B;flex:none;}',
        '#ch-bar .ch-track{flex:1;height:7px;border-radius:4px;background:rgba(255,255,255,.10);overflow:hidden;}',
        '#ch-bar .ch-fill{height:100%;width:0%;border-radius:4px;background:#10B981;transition:width .35s ease;}',
        '#ch-bar .ch-num{font-size:.72rem;font-weight:800;color:var(--text-gray);flex:none;}',
        '#ch-bar .ch-opp{font-size:.7rem;font-weight:700;color:#F59E0B;flex:none;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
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
        overlay.addEventListener('click', function (e) { if (e.target === overlay) overlay.classList.remove('active'); });
        $('ch-x').addEventListener('click', function () { overlay.classList.remove('active'); });

        var count = document.createElement('div');
        count.className = 'ch-count';
        count.id = 'ch-count';
        document.body.appendChild(count);

        var bar = document.createElement('div');
        bar.id = 'ch-bar';
        bar.innerHTML =
            '<span class="ch-badge">⚔️ RACE</span>' +
            '<span class="ch-track"><span class="ch-fill" id="ch-me-fill"></span></span>' +
            '<span class="ch-num" id="ch-me-num">0/0</span>' +
            '<span class="ch-opp" id="ch-opp-name">Friend</span>';
        document.body.appendChild(bar);
    }

    function injectNav() {
        if ($('nav-challenge')) return;
        var hist = $('nav-history');
        if (!hist) return;
        var item = document.createElement('div');
        item.className = 'nav-item';
        item.id = 'nav-challenge';
        item.innerHTML = '<i class="ri-flashlight-line"></i><span>Challenge</span>';
        item.addEventListener('click', function () { window.switchMode('challenge'); });
        hist.parentNode.insertBefore(item, hist.nextSibling);
    }

    function injectView() {
        if ($('view-challenge')) return;
        var host = document.querySelector('#view-dashboard') ? document.querySelector('#view-dashboard').parentNode : document.body;
        var v = document.createElement('div');
        v.id = 'view-challenge';
        v.className = 'view-section';
        v.innerHTML = '<div style="max-width: 1200px; margin: 0 auto; width: 100%;">' +
            '<h2 style="margin-bottom: 1.5rem; font-weight: 800; font-size: 2rem;">⚔️ Challenge a Friend</h2>' +
            '<div id="ch-page"></div></div>';
        host.appendChild(v);
    }

    function showChallengeView() {
        injectView();
        document.querySelectorAll('.view-section').forEach(function (el) { el.classList.remove('active'); el.style.display = 'none'; });
        document.querySelectorAll('.nav-item').forEach(function (el) { el.classList.remove('active'); });
        var v = $('view-challenge');
        if (v) { v.style.display = 'block'; v.classList.add('active'); }
        var n = $('nav-challenge');
        if (n) n.classList.add('active');
        document.body.classList.remove('focus-mode');
        renderPage();
    }

    function page() { return $('ch-page'); }

    function renderPage(state, arg) {
        if (state === 'waiting') return pageWaiting();
        if (state === 'ready') return pageReady();
        return pageHome(arg);
    }

    function yearModules() {
        var y = '1';
        try { y = localStorage.getItem('medStorm_year') || '1'; } catch (e) { }
        if (y === '2') return ['Endocrine', 'Genital', 'Urinary', 'EGU', 'GIT', 'CNS', 'Communication Step 2', 'Professionalism'];
        if (y === '3') return ['ID1', 'ID2'];
        return ['Terminology', 'Foundation', 'Blood', 'MSK', 'CVS', 'Communication Step 1'];
    }

    /* ---------------- create ---------------- */

    function moduleCardsHtml() {
        var mods = yearModules().filter(function (m) {
            try { return !window.checkModuleAccess || window.checkModuleAccess(m); } catch (e) { return true; }
        });
        return mods.map(function (m) {
            return '<div class="module-card" data-chmod="' + esc(m) + '" style="cursor:pointer;">' +
                '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
                '<span style="font-weight:800;font-size:1.05rem;">' + esc(m) + '</span>' +
                '<i class="ri-flashlight-line" style="color:var(--accent);font-size:1.2rem;"></i></div>' +
                '<div style="font-size:.8rem;color:var(--text-gray);margin-top:6px;">Race a friend on ' + esc(m) + '</div></div>';
        }).join('');
    }

    function pageHome(prefill) {
        page().innerHTML =
            '<div style="background:var(--bg-card);border-radius:16px;padding:1.25rem 1.5rem;margin-bottom:1.5rem;">' +
            '<div style="font-weight:800;margin-bottom:6px;">Start a race</div>' +
            '<div style="color:var(--text-gray);font-size:.88rem;">Pick a module, then choose the lesson, the number of questions and the time exactly like a normal solve. You get a code and a link to send to your friend. Highest score wins; on a tie, the faster time wins.</div>' +
            '</div>' +
            '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:1rem;margin-bottom:1.5rem;">' + moduleCardsHtml() + '</div>' +
            '<div style="background:var(--bg-card);border-radius:16px;padding:1.25rem 1.5rem;">' +
            '<div style="font-weight:800;margin-bottom:10px;">Join a challenge</div>' +
            '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">' +
            '<input id="ch-code-in" maxlength="8" placeholder="ABC123" autocomplete="off" spellcheck="false" value="' + esc(prefill || '') + '" ' +
            'style="flex:1;min-width:160px;padding:12px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:var(--text-main,#fff);font-weight:800;letter-spacing:.2em;text-align:center;text-transform:uppercase;font-size:1rem;">' +
            '<button class="quiz-btn btn-primary" id="ch-join-go" type="button" style="padding:12px 22px;">Join</button></div>' +
            '<div class="ch-err" id="ch-err"></div></div>';

        Array.prototype.forEach.call(page().querySelectorAll('[data-chmod]'), function (el) {
            el.addEventListener('click', function () { pickModule(el.getAttribute('data-chmod')); });
        });
        var input = $('ch-code-in');
        $('ch-join-go').addEventListener('click', function () { doJoin(input.value); });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') doJoin(input.value); });
    }

    async function pickModule(mod) {
        if (!uid()) { toast('Sign in first.', 'error'); return; }
        window.__chCreating = true;
        await loadSolvedSet(mod);
        window.__chPoolFilterFn = function (q) { return !inSolved(q); };
        window.__chAllQuestions = true;   // a challenge offers the whole pool, not only what I have not solved
        armFlagGuard();
        try {
            if (window.openStartModal) {
                await window.openStartModal(mod, false, null, true);
            } else { toast('Could not open the solve screen.', 'error'); window.__chCreating = false; }
        } catch (e) { window.__chCreating = false; }
    }

    // Clear the "whole pool" flag as soon as the solve modal closes, so a normal
    // solve opened afterwards counts only unsolved questions again.
    function armFlagGuard() {
        var iv = setInterval(function () {
            var m = $('start-modal');
            if (!m || !m.classList.contains('active')) {
                if (!window.__chCreating) { window.__chAllQuestions = false; window.__chPoolFilterFn = null; }
                clearInterval(iv);
            }
        }, 500);
        setTimeout(function () { clearInterval(iv); if (!window.__chCreating) { window.__chAllQuestions = false; window.__chPoolFilterFn = null; } }, 180000);
    }

    // Called from the site's own Start Solving button while __chCreating is set.
    async function createFromStartModal() {
        window.__chAllQuestions = false;
        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S || !S.module) { toast('Pick a module first.', 'error'); return; }
        var mod = S.module;
        var topics = (S.selectedSubtopics || []).slice();

        var countEl = document.getElementById('custom-count');
        var count = S.settings && S.settings.count !== 'max' ? parseInt(S.settings.count, 10) : 0;
        if (countEl && countEl.value) count = parseInt(countEl.value, 10) || count;
        if (!count || count < 1) count = 10;
        if (count > 250) count = 250;

        var perQ = 0;
        var customTimeEl = document.getElementById('custom-time');
        if (customTimeEl && customTimeEl.value) perQ = parseInt(customTimeEl.value, 10) || 0;
        else if (S.settings && S.settings.time > 0) perQ = S.settings.time;

        var limit;
        if (S.quizMode === 'exam') limit = count * 60 + Math.ceil(count / 5) * 60;
        else limit = perQ > 0 ? perQ * count : 0;

        if (typeof window.closeModal === 'function') { try { window.closeModal(); } catch (e) { } }
        showChallengeView();
        try {
            if (!(await ensureModule(mod))) throw new Error('Could not load ' + mod + ' questions.');
            var pool = poolFor(mod, topics, true);
            if (pool.length < 3) throw new Error('Not enough questions in that selection.');
            var picked = pickQuestions(pool, Math.min(count, pool.length), Math.floor(Math.random() * 2147483000));
            var keys = picked.map(function (q) { return String(q.id || q.q); });
            var seed = Math.floor(Math.random() * 2147483000);
            await createChallenge(mod, topics, keys.length, limit, keys, seed);
        } catch (e) {
            toast(errText(e), 'error');
            renderPage();
        }
    }

    async function createChallenge(mod, topics, count, timeLimit, keys, seed) {
        var code = newCode();
        var cfg = {
            code: code,
            module: mod,
            topics: topics || [],
            count: count,
            keys: keys || [],
            timeLimit: timeLimit || 0,
            seed: seed || Math.floor(Math.random() * 2147483000),
            createdAt: Date.now(),
            hostUid: uid(),
            hostName: uname(),
            guestUid: null,
            guestName: null,
            status: 'open',
            hostScore: null, hostTotal: null, hostSeconds: null, hostFinishedAt: null,
            guestScore: null, guestTotal: null, guestSeconds: null, guestFinishedAt: null
        };
        await setDoc(userRef(uid()), { challenge: cfg }, { merge: true });
        st.code = code; st.role = 'host'; st.cfg = cfg;
        st.started = false; st.finished = false; st.resultShown = false; st.opp = null;
        try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'host', at: Date.now() })); } catch (e) { }
        renderPage('waiting');
        waitForGuest();
    }

    /* ---------------- waiting for the guest (host) ---------------- */

    function waitForGuest() {
        clearTimeout(st.joinTimer);
        var deadline = Date.now() + JOIN_WAIT_MS;
        var tick = async function () {
            if (!st.code || st.role !== 'host' || st.started) return;
            if (Date.now() > deadline) { setWaitText('No one joined yet. The code stays valid for a few hours.'); return; }
            try {
                var q = query(collection(window.db, 'users'), where('challengeGuest.code', '==', st.code), limit(1));
                var snap = await getDocs(q);
                if (!snap.empty) {
                    var gdoc = snap.docs[0];
                    var g = gdoc.data().challengeGuest || {};
                    var mine = gdoc.id === uid();
                    var ours = g.code === st.code && g.hostUid === uid();
                    var stale = g.joinedAt ? (Date.now() - tsMs(g.joinedAt) > EXPIRY_MS) : false;
                    if (!mine && ours && !stale) {
                        st.cfg.guestUid = gdoc.id;
                        st.cfg.guestName = g.guestName || 'Your friend';
                        toast(st.cfg.guestName + ' joined — starting…');
                        beginCountdown(Date.now() + START_DELAY_MS);
                        return;
                    }
                }
            } catch (e) { console.warn('[challenge] waiting poll failed', e); }
            st.joinTimer = setTimeout(tick, JOIN_POLL_MS);
        };
        st.joinTimer = setTimeout(tick, 1200);
    }

    function setWaitText(txt) {
        var el = $('ch-wait-txt');
        if (el) el.textContent = txt;
    }

    function pageWaiting() {
        page().innerHTML =
            '<div style="background:var(--bg-card);border-radius:16px;padding:1.5rem;">' +
            '<div style="font-weight:800;font-size:1.15rem;margin-bottom:4px;">Challenge created</div>' +
            '<div style="color:var(--text-gray);font-size:.86rem;margin-bottom:14px;">Send this to your friend. The race starts the moment they join.</div>' +
            '<div class="ch-code" id="ch-code-out">' + esc(st.code) + '</div>' +
            '<div class="ch-link">' + esc(shareLink(st.code)) + '</div>' +
            '<div style="display:flex;gap:10px;flex-wrap:wrap;">' +
            '<button class="quiz-btn btn-secondary" id="ch-copy-code" type="button">Copy code</button>' +
            '<button class="quiz-btn btn-primary" id="ch-copy-link" type="button">Copy link</button></div>' +
            '<div class="ch-wait"><span class="ch-dot"></span><span id="ch-wait-txt">Waiting for your friend to join…</span></div>' +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div style="margin-top:14px;"><button class="quiz-btn btn-secondary" id="ch-cancel" type="button">Cancel challenge</button></div>' +
            '</div>';
        $('ch-copy-code').addEventListener('click', function () { copyText(st.code, 'Code copied'); });
        $('ch-copy-link').addEventListener('click', function () { copyText(shareLink(st.code), 'Link copied'); });
        $('ch-cancel').addEventListener('click', cancelChallenge);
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

    async function cancelChallenge() {
        clearTimeout(st.joinTimer);
        try { await updateDoc(userRef(uid()), { challenge: deleteField() }); } catch (e) { }
        try { localStorage.removeItem('medStorm_ch_active'); } catch (e) { }
        st.code = null; st.role = null; st.cfg = null; st.started = false; st.finished = false;
        renderPage();
        toast('Challenge cancelled');
    }

    /* ---------------- join (guest) ---------------- */

    async function doJoin(rawCode) {
        var code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        var err = $('ch-err');
        if (err) err.textContent = '';
        if (!uid()) { if (err) err.textContent = 'Sign in first, then join.'; return; }
        if (code.length !== 6) { if (err) err.textContent = 'The code is 6 characters.'; return; }
        var btn = $('ch-join-go');
        if (btn) { btn.disabled = true; btn.textContent = 'Joining…'; }
        try {
            var q = query(collection(window.db, 'users'), where('challenge.code', '==', code), limit(1));
            var snap = await getDocs(q);
            if (snap.empty) throw new Error('No challenge with that code. Check it and try again.');
            var hostDoc = snap.docs[0];
            var cfg = hostDoc.data().challenge || {};
            if (cfg.hostUid === uid()) throw new Error('That is your own challenge — send the code to your friend.');
            if (cfg.status === 'done') throw new Error('That challenge has already finished.');
            if (cfg.guestUid && cfg.guestUid !== uid()) throw new Error('Two players are already in this challenge.');
            if (cfg.createdAt && Date.now() - cfg.createdAt > EXPIRY_MS) throw new Error('That challenge has expired.');

            cfg.hostUid = cfg.hostUid || hostDoc.id;
            await updateDoc(userRef(uid()), {
                challengeGuest: {
                    code: code,
                    hostUid: cfg.hostUid,
                    hostName: cfg.hostName || 'Your friend',
                    guestName: uname(),
                    module: cfg.module,
                    count: cfg.count,
                    joinedAt: serverTimestamp(),
                    status: 'solving',
                    guestScore: null, guestTotal: null, guestSeconds: null, guestFinishedAt: null
                }
            });
            st.code = code; st.role = 'guest'; st.cfg = cfg;
            st.started = false; st.finished = false; st.resultShown = false; st.opp = null;
            try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'guest', at: Date.now() })); } catch (e) { }
            renderPage('ready');
        } catch (e) {
            if (err) err.textContent = errText(e);
            if (btn) { btn.disabled = false; btn.textContent = 'Join'; }
        }
    }

    function pageReady() {
        var c = st.cfg || {};
        page().innerHTML =
            '<div style="background:var(--bg-card);border-radius:16px;padding:1.5rem;">' +
            '<div style="font-weight:800;font-size:1.15rem;margin-bottom:4px;">You are in</div>' +
            '<div style="color:var(--text-gray);font-size:.9rem;margin-bottom:12px;">' + esc(c.hostName || 'Your friend') + ' vs you</div>' +
            '<div style="font-weight:700;margin-bottom:16px;">' + esc(c.module || '') + ' · ' + (c.count || 0) + ' questions' +
            (c.timeLimit ? ' · ' + fmtDur(c.timeLimit) + ' limit' : ' · no time limit') + '</div>' +
            '<button class="quiz-btn btn-primary" id="ch-go" type="button" style="padding:12px 22px;">Start the race</button>' +
            '</div>';
        $('ch-go').addEventListener('click', function () { beginCountdown(Date.now() + START_DELAY_MS); });
        setTimeout(function () { if (!st.started) beginCountdown(Date.now() + START_DELAY_MS); }, 2500);
    }

    /* ---------------- countdown + exam ---------------- */

    function beginCountdown(startAt) {
        if (st.started || st.counting) return;
        st.counting = true;
        clearTimeout(st.joinTimer);
        var box = $('ch-count');
        if (!box) { startExam(); return; }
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
        if (st.started || !st.cfg) return;
        var c = st.cfg, mod = c.module;
        if (!st.solved) { try { await loadSolvedSet(mod); } catch (e) { } }
        if (!(await ensureModule(mod))) { toast('Could not load the questions for this challenge.', 'error'); return; }
        var qs = resolveKeys(mod, c);
        if (!qs.length) {
            // one forced refresh in case this device holds an older copy of the module
            try { if (window.fetchSingleModuleFromDB) await window.fetchSingleModuleFromDB(mod, true); } catch (e) { }
            qs = resolveKeys(mod, c);
        }
        if (!qs.length) { toast('No questions available for this challenge.', 'error'); return; }

        st.started = true;
        st.startedAt = Date.now();
        st.finished = false;
        st.resultShown = false;
        st.myTotal = qs.length;

        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S) return;

        S.module = mod;
        S.mode = 'normal';
        S.quizMode = 'exam';
        S.selectedSubtopics = (c.topics || []).slice();
        S.settings = { count: qs.length, time: c.timeLimit || 0 };
        S.examId = null;
        S.resumingId = null;
        S.isSinglePreview = false;
        S.isChallenge = true;
        S.queue = qs;
        S.answers = new Array(qs.length).fill(null);
        S.questionTimes = new Array(qs.length).fill(0);
        S.examTimeLeft = c.timeLimit || 0;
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
        if (c.timeLimit > 0 && window.startExamTimer) window.startExamTimer();
        if (window.loadQuestion) window.loadQuestion();

        var old = $('ch-result');
        if (old) old.remove();
        renderBar();
    }

    function myAnswered() {
        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S || !Array.isArray(S.answers)) return 0;
        return S.answers.filter(function (a) { return a !== null && a !== -1; }).length;
    }

    function renderBar() {
        var total = st.myTotal || (st.cfg && st.cfg.count) || 0;
        var mine = st.finished ? total : myAnswered();
        var fill = $('ch-me-fill'), num = $('ch-me-num'), opp = $('ch-opp-name');
        if (fill) fill.style.width = (total ? Math.min(100, Math.round(mine / total * 100)) : 0) + '%';
        if (num) num.textContent = mine + '/' + total;
        if (opp) {
            var name = st.role === 'host' ? (st.cfg.guestName || 'Friend') : (st.cfg.hostName || 'Friend');
            opp.textContent = st.finished ? ('vs ' + name) : ('vs ' + name + ' · racing');
        }
    }

    /* ---------------- finishing ---------------- */

    async function submitResult(score, total, seconds) {
        st.finished = true;
        st.myScore = score;
        st.myTotal = total;
        st.mySeconds = seconds;
        renderBar();
        var patch = {};
        try {
            var S = window._getInternalSession ? window._getInternalSession() : null;
            var mod = st.cfg && st.cfg.module;
            if (S && mod && Array.isArray(S.queue) && Array.isArray(S.answers)) {
                var mine = st.solved ? Array.from(st.solved) : [];
                var seen = {};
                mine.forEach(function (k) { seen[k] = 1; });
                S.queue.forEach(function (q, i) {
                    if (S.answers[i] === null || S.answers[i] === -1) return;
                    var k = keyOf(q);
                    if (k && !seen[k]) { seen[k] = 1; mine.push(k); }
                });
                if (mine.length > SOLVED_CAP) mine = mine.slice(mine.length - SOLVED_CAP);
                st.solved = new Set(mine);
                patch['challengeSolved.' + mod] = mine;
            }
        } catch (e) { }
        if (st.role === 'host') {
            Object.assign(patch, {
                'challenge.status': 'done',
                'challenge.hostScore': score,
                'challenge.hostTotal': total,
                'challenge.hostSeconds': Math.round(seconds || 0),
                'challenge.hostFinishedAt': serverTimestamp(),
                'challenge.guestUid': st.cfg.guestUid || null,
                'challenge.guestName': st.cfg.guestName || null
            });
        } else {
            Object.assign(patch, {
                'challengeGuest.status': 'done',
                'challengeGuest.guestScore': score,
                'challengeGuest.guestTotal': total,
                'challengeGuest.guestSeconds': Math.round(seconds || 0),
                'challengeGuest.guestFinishedAt': serverTimestamp()
            });
        }
        try { await updateDoc(userRef(uid()), patch); } catch (e) { console.warn('[challenge] result write failed', e); }
        try { renderResult(); } catch (e) { }
        try {
            var mine = await getDoc(userRef(uid()));
            var md = mine.exists() ? mine.data() : {};
            st.myAt = st.role === 'host' ? tsMs((md.challenge || {}).hostFinishedAt) : tsMs((md.challengeGuest || {}).guestFinishedAt);
        } catch (e) { }
        pollOpponent(FINISH_POLL_TRIES);
    }

    // Read the other side's document until they have a finish time (or we give up).
    async function pollOpponent(triesLeft) {
        if (!st.cfg) return;
        var oppUid = st.role === 'host' ? st.cfg.guestUid : st.cfg.hostUid;
        if (!oppUid && st.role === 'host') {
            try {
                var qs = await getDocs(query(collection(window.db, 'users'), where('challengeGuest.code', '==', st.code), limit(1)));
                if (!qs.empty) { oppUid = qs.docs[0].id; st.cfg.guestUid = oppUid; st.cfg.guestName = (qs.docs[0].data().challengeGuest || {}).guestName || st.cfg.guestName; }
            } catch (e) { }
        }
        if (!oppUid) { renderResult(); return; }
        try {
            var snap = await getDoc(userRef(oppUid));
            if (snap.exists()) {
                var d = snap.data();
                var g = d.challengeGuest || {};
                var h = d.challenge || {};
                var res = st.role === 'host'
                    ? { done: g.guestFinishedAt != null, score: g.guestScore, total: g.guestTotal, secs: g.guestSeconds, at: tsMs(g.guestFinishedAt) }
                    : { done: h.hostFinishedAt != null, score: h.hostScore, total: h.hostTotal, secs: h.hostSeconds, at: tsMs(h.hostFinishedAt) };
                if (res.done) { st.opp = res; renderResult(); return; }
            }
        } catch (e) { console.warn('[challenge] opponent read failed', e); }
        if (triesLeft > 0) {
            st.finishTimer = setTimeout(function () { pollOpponent(triesLeft - 1); }, FINISH_POLL_MS);
        } else {
            renderResult();
        }
    }

    function renderResult() {
        if (!st.cfg) return;
        var resultsView = $('view-results');
        if (!resultsView) return;
        var res = $('ch-result');
        if (!res) {
            res = document.createElement('div');
            res.id = 'ch-result';
            res.className = 'ch-result';
            var anchor = resultsView.querySelector('.results-container');
            if (anchor) anchor.insertBefore(res, anchor.querySelector('.score-ring') || anchor.firstChild);
            else resultsView.appendChild(res);
        }

        var oppName = st.role === 'host' ? (st.cfg.guestName || 'Your friend') : (st.cfg.hostName || 'Your friend');
        var myScore = st.myScore, myTotal = st.myTotal, mySec = st.mySeconds;
        var opp = st.opp;

        var head, note;
        var RULE = 'Highest score wins · on a tie, the faster time wins.';
        if (opp && opp.done && myScore != null) {
            var myT = myTotal || 0, opT = opp.total || 0;
            var myPct = myT ? myScore / myT : 0;
            var opPct = opT ? (opp.score || 0) / opT : 0;
            var who;
            if (myScore !== (opp.score == null ? -1 : opp.score) && myT === opT) {
                who = myScore > opp.score ? 'me' : 'them';
            } else if (myPct !== opPct) {
                who = myPct > opPct ? 'me' : 'them';
            } else if (mySec != null && opp.secs != null && mySec !== opp.secs) {
                who = mySec < opp.secs ? 'me' : 'them';
            } else {
                who = 'draw';
            }
            head = who === 'draw' ? '🤝 It is a draw' : (who === 'me' ? '🏆 You win!' : ('🏆 ' + esc(oppName) + ' wins'));
            note = RULE;
        } else if (st.finished) {
            head = '⏳ Waiting for ' + esc(oppName) + '…';
            note = 'Your score is in. ' + RULE;
        } else {
            head = '⚔️ Race over';
            note = '';
        }

        var rows = '';
        rows += '<div class="ch-score-row"><span>You</span><b>' + (myScore == null ? '—' : myScore) + '/' + (myTotal == null ? '—' : myTotal) +
            (mySec != null ? ' · ' + fmtDur(mySec) : '') + '</b></div>';
        rows += '<div class="ch-score-row"><span>' + esc(oppName) + '</span><b>' +
            (opp && opp.done ? ((opp.score == null ? '—' : opp.score) + '/' + (opp.total == null ? '—' : opp.total) + (opp.secs != null ? ' · ' + fmtDur(opp.secs) : '')) : 'still solving') + '</b></div>';

        res.innerHTML = '<div class="ch-win">' + head + '</div>' + rows + '<div class="ch-note">' + note + '</div>';

        if (!st.resultShown) {
            st.resultShown = true;
            if (opp && opp.done && head.indexOf('You win') > -1 && window.confetti) {
                try { confetti({ particleCount: 120, spread: 80, origin: { y: .5 } }); } catch (e) { }
            }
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
                    st.myAt = Date.now();   // local finish instant, refined below by the server stamp
                    submitResult(S.score, S.queue.length, secs);
                }
                return r;
            };
        }

        var origAnswer = window.handleAnswer;
        if (typeof origAnswer === 'function') {
            window.handleAnswer = function () {
                var r = origAnswer.apply(this, arguments);
                try { if (st.started && !st.finished) renderBar(); } catch (e) { }
                return r;
            };
        }

        var origExit = window.exitQuiz;
        if (typeof origExit === 'function') {
            window.exitQuiz = function () {
                document.body.classList.remove('ch-mode');
                return origExit.apply(this, arguments);
            };
        }

        var origSwitch = window.switchMode;
        if (typeof origSwitch === 'function') {
            window.switchMode = function (mode) {
                document.body.classList.remove('ch-mode');
                if (mode === 'challenge') {
                    try { origSwitch.call(this, 'dashboard'); } catch (e) { }
                    showChallengeView();
                    return;
                }
                return origSwitch.apply(this, arguments);
            };
        }

        var origLaunch = window.launchQuiz;
        if (typeof origLaunch === 'function') {
            window.launchQuiz = function () {
                if (!window.__chCreating) return origLaunch.apply(this, arguments);
                window.__chCreating = false;
                createFromStartModal();
            };
        }
    }

    /* ---------------- deep link + boot ---------------- */

    function handleDeepLink() {
        var code = null;
        try { code = new URLSearchParams(location.search).get('challenge'); } catch (e) { }
        if (!code) return;
        code = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (code.length !== 6) return;
        waitForUser(function () {
            if (st.started) return;
            var show = function () {
                showChallengeView();
                renderPage('home', code);
                var input = $('ch-code-in');
                if (input) { input.value = code; }
            };
            show();
            // the app's own load/auth callback can switch back to the dashboard after us,
            // so keep re-showing for a few seconds until it settles
            var n = 0;
            var iv = setInterval(function () {
                n++;
                if (st.started || n > 30) { clearInterval(iv); return; }
                var v = $('view-challenge');
                if (v && !v.classList.contains('active')) show();
            }, 500);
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
                var snap = await getDoc(userRef(uid()));
                var d = snap.exists() ? snap.data() : {};
                if (info.role === 'host' && d.challenge && d.challenge.code === info.code && d.challenge.status !== 'done') {
                    st.code = info.code; st.role = 'host'; st.cfg = d.challenge;
                    showChallengeView(); renderPage('waiting'); waitForGuest();
                } else if (info.role === 'guest' && d.challengeGuest && d.challengeGuest.code === info.code) {
                    try { localStorage.removeItem('medStorm_ch_active'); } catch (e) { }
                }
            } catch (e) { }
        });
    }

    function boot() {
        injectUI();
        hook();
        var tries = 0;
        var iv = setInterval(function () {
            tries++;
            injectNav();
            if ($('nav-history') || tries > 40) clearInterval(iv);
        }, 250);
        handleDeepLink();
        setTimeout(restoreActive, 1500);
    }

    window.__chOpenCreate = function () { showChallengeView(); };
    window.__chOpenJoin = function () { showChallengeView(); };
    window.__chState = st;

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
