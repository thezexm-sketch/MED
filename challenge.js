/* =====================================================================
   Online challenge — asamcqs test build (Dec 2026)

   2 to 5 players race the same exam. Highest score wins, faster time
   breaks a tie. Everything a player can write lives in their OWN
   users/<uid> document, because that is the only document a signed-in
   student may write; any signed-in user may read another user's
   document, which is how the board and the hall of fame are built.

   Cost per challenge (n players):
     writes : host 1 at create + 1 per join detected + 1 at 33% + 1 at 66%
              + 1 at finish; each guest 1 at join + 1 at 33% + 1 at 66%
              + 1 at finish.  Never per answer, no listeners.
     reads  : lobby polling while people join, then a board poll every
              30s during the race (each poll = one read per other player)
              and the finish check.
   ===================================================================== */
import {
    doc, getDoc, getDocs, setDoc, updateDoc, collection, query, where, limit, deleteField, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

(function () {
    'use strict';

    var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var MAX_PLAYERS = 5;
    var START_DELAY_MS = 5000;
    var LOBBY_POLL_MS = 20000;
    var LOBBY_MAX_POLLS = 30;
    var BOARD_POLL_MS = 120000;
    var BOARD_MAX_POLLS = 5;
    var FINISH_POLL_MS = 20000;
    var FINISH_POLL_TRIES = 6;
    var EXPIRY_MS = 6 * 60 * 60 * 1000;
    var SOLVED_CAP = 800;

    var st = {
        code: null,
        role: null,
        cfg: null,          // host's challenge object
        board: [],          // [{uid,name,photo,prog,score,total,seconds,finishedAt,isHost}]
        started: false,
        startedAt: 0,
        finished: false,
        myScore: null,
        myTotal: null,
        mySeconds: null,
        myAt: null,
        solved: null,
        solvedArr: [],
        solvedMod: null,
        timers: [],
        counting: false,
        resultShown: false,
        lobbyTimer: null,
        lobbyPolls: 0,
        boardTimer: null,
        boardPolls: 0,
        finishTimer: null,
        joinedSeen: {},
        lastProgSent: -1
    };

    /* ---------------- helpers ---------------- */

    function $(id) { return document.getElementById(id); }
    function uid() { return window.currentUserId || null; }
    function uname() { try { return localStorage.getItem('medStorm_username') || 'Player'; } catch (e) { return 'Player'; } }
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
    function initials(name) {
        var p = String(name || '?').trim().split(/\s+/);
        return ((p[0] || '?')[0] + (p[1] ? p[1][0] : '')).toUpperCase();
    }

    /* ---------------- avatars ---------------- */

    function myPhoto() {
        try { return localStorage.getItem('medStorm_avatar_' + uid()) || ''; } catch (e) { return ''; }
    }
    // Keep the stored copy tiny: 96px square JPEG, a few KB at most.
    function shrinkPhoto(src, cb) {
        if (!src) return cb('');
        if (!/^data:image/.test(src)) return cb(src);
        try {
            var img = new Image();
            img.onload = function () {
                try {
                    var s = 96, c = document.createElement('canvas');
                    c.width = s; c.height = s;
                    var ctx = c.getContext('2d');
                    var side = Math.min(img.width, img.height);
                    ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, s, s);
                    cb(c.toDataURL('image/jpeg', 0.7));
                } catch (e) { cb(''); }
            };
            img.onerror = function () { cb(''); };
            img.src = src;
        } catch (e) { cb(''); }
    }
    function avatarHtml(photo, name, size, cls) {
        size = size || 40;
        var stl = 'width:' + size + 'px;height:' + size + 'px;border-radius:50%;flex:none;object-fit:cover;';
        if (photo) return '<img src="' + esc(photo) + '" alt="" class="' + (cls || '') + '" style="' + stl + 'border:2px solid rgba(255,255,255,.18);">';
        return '<span class="' + (cls || '') + '" style="' + stl + 'display:inline-flex;align-items:center;justify-content:center;' +
            'background:linear-gradient(135deg,#10B981,#3B82F6);color:#fff;font-weight:800;font-size:' + Math.round(size * 0.38) + 'px;' +
            'border:2px solid rgba(255,255,255,.18);">' + esc(initials(name)) + '</span>';
    }

    /* ---------------- challenge-only solved set ---------------- */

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
        '.ch-card{background:var(--bg-card,#1F2924);border:1px solid rgba(255,255,255,.07);border-radius:18px;padding:20px 22px;}',
        '.ch-btn{border:none;border-radius:11px;padding:10px 18px;font-weight:800;font-size:.86rem;cursor:pointer;font-family:inherit;',
        'background:var(--accent);color:#fff;transition:transform .12s ease,opacity .12s ease;}',
        '.ch-btn:active{transform:scale(.97);}.ch-btn[disabled]{opacity:.45;cursor:not-allowed;}',
        '.ch-btn.ghost{background:rgba(255,255,255,.07);color:var(--text-main,#fff);border:1px solid rgba(255,255,255,.14);}',
        '.ch-err{color:var(--primary-red,#ef4444);font-size:.83rem;font-weight:600;margin-top:10px;min-height:18px;}',
        '.ch-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:2.2rem;font-weight:800;letter-spacing:.3em;text-align:center;',
        'padding:16px 8px;border-radius:14px;background:rgba(59,130,246,.10);border:1px dashed rgba(59,130,246,.45);margin:10px 0;}',
        '.ch-link{font-size:.75rem;word-break:break-all;color:var(--text-gray);background:rgba(255,255,255,.04);padding:10px 12px;border-radius:10px;}',
        '.ch-dot{width:9px;height:9px;border-radius:50%;background:var(--accent);animation:chPulse 1.2s infinite;display:inline-block;}',
        '@keyframes chPulse{0%,100%{opacity:.25;transform:scale(.8);}50%{opacity:1;transform:scale(1.15);}}',
        '.ch-wait{display:flex;align-items:center;gap:10px;font-size:.86rem;color:var(--text-gray);margin-top:12px;}',
        '.ch-roster{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:14px 0;}',
        '.ch-player{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.08);',
        'border-radius:14px;padding:10px 12px;}',
        '.ch-player.me{border-color:rgba(16,185,129,.5);background:rgba(16,185,129,.10);}',
        '.ch-player .ch-pname{font-weight:800;font-size:.86rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.ch-player .ch-psub{font-size:.7rem;color:var(--text-gray);font-weight:600;}',
        '.ch-slot{border:1px dashed rgba(255,255,255,.14);border-radius:14px;padding:10px 12px;display:flex;align-items:center;gap:10px;',
        'color:var(--text-gray);font-size:.8rem;font-weight:700;}',
        '.ch-count{position:fixed;inset:0;z-index:100001;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.86);',
        'color:#fff;font-size:6rem;font-weight:900;}.ch-count.active{display:flex;}',
        /* exam bar */
        '#ch-bar{display:none;position:fixed;top:5px;left:0;right:0;z-index:9998;background:rgba(10,14,12,.95);',
        'border-bottom:1px solid rgba(255,255,255,.10);padding:6px 10px;backdrop-filter:blur(8px);}',
        'body.ch-mode.focus-mode #ch-bar{display:block;}',
        'body.ch-mode .results-container{overflow-y:auto;justify-content:flex-start;padding-top:12px;}',
        'body.ch-mode #view-results{overflow-y:auto;}',
        'body.ch-mode #view-quiz{padding-top:var(--ch-bar-h,96px);}',
        '#ch-bar .ch-brow{display:flex;align-items:center;gap:8px;height:19px;}',
        '#ch-bar .ch-brow + .ch-brow{margin-top:2px;}',
        '#ch-bar .ch-bname{font-size:.68rem;font-weight:800;width:74px;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-gray);}',
        '#ch-bar .ch-brow.me .ch-bname{color:#10B981;}',
        '#ch-bar .ch-track{flex:1;height:6px;border-radius:4px;background:rgba(255,255,255,.10);overflow:hidden;}',
        '#ch-bar .ch-fill{height:100%;width:0%;border-radius:4px;background:rgba(148,163,184,.85);transition:width .4s ease;}',
        '#ch-bar .ch-brow.me .ch-fill{background:#10B981;}',
        '#ch-bar .ch-brow.done .ch-fill{background:#F59E0B;}',
        '#ch-bar .ch-bnum{font-size:.66rem;font-weight:800;color:var(--text-gray);width:52px;text-align:right;flex:none;}',
        '#ch-bar .ch-av{width:16px;height:16px;border-radius:50%;flex:none;object-fit:cover;}',
        /* hall of fame */
        '.ch-hof{max-width:560px;margin:0 auto 24px;}',
        '.ch-hof h3{text-align:center;font-weight:900;font-size:1.25rem;margin:0 0 4px;}',
        '.ch-hof .ch-hof-sub{text-align:center;color:var(--text-gray);font-size:.8rem;margin-bottom:18px;}',
        '.ch-podium{display:flex;align-items:flex-end;justify-content:center;gap:10px;margin-bottom:18px;}',
        '.ch-pod{flex:1;max-width:150px;border-radius:16px 16px 12px 12px;padding:14px 8px 12px;text-align:center;position:relative;',
        'border:1px solid rgba(255,255,255,.10);background:rgba(255,255,255,.05);}',
        '.ch-pod .ch-crown{position:absolute;top:-20px;left:50%;transform:translateX(-50%);font-size:1.5rem;}',
        '.ch-pod .ch-pod-name{font-weight:800;font-size:.82rem;margin:8px auto 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:126px;}',
        '.ch-pod .ch-pod-rank{font-weight:900;font-size:.78rem;color:var(--text-gray);letter-spacing:.5px;}',
        '.ch-pod .ch-pod-score{font-weight:900;font-size:1.05rem;margin-top:2px;}',
        '.ch-pod .ch-pod-time{font-size:.7rem;color:var(--text-gray);}',
        '.ch-pod.p1{background:linear-gradient(180deg,rgba(245,197,66,.28),rgba(245,197,66,.06));border-color:rgba(245,197,66,.65);',
        'box-shadow:0 0 26px rgba(245,197,66,.22);padding-top:24px;transform:translateY(-10px);}',
        '.ch-pod.p2{background:linear-gradient(180deg,rgba(192,192,192,.20),rgba(192,192,192,.05));border-color:rgba(192,192,192,.5);}',
        '.ch-pod.p3{background:linear-gradient(180deg,rgba(205,127,50,.20),rgba(205,127,50,.05));border-color:rgba(205,127,50,.5);}',
        '.ch-hof-row{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:rgba(255,255,255,.04);',
        'border:1px solid rgba(255,255,255,.07);margin-top:8px;}',
        '.ch-hof-row.me{border-color:rgba(16,185,129,.45);background:rgba(16,185,129,.08);}',
        '.ch-hof-rank{font-weight:900;width:22px;text-align:center;color:var(--text-gray);}',
        '.ch-hof-name{flex:1;font-weight:800;font-size:.88rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.ch-hof-score{font-weight:900;font-size:.9rem;}',
        '.ch-hof-time{font-size:.72rem;color:var(--text-gray);width:46px;text-align:right;}'
    ].join('');

    /* ---------------- UI scaffolding ---------------- */

    function injectUI() {
        if ($('ch-style')) return;
        var style = document.createElement('style');
        style.id = 'ch-style';
        style.textContent = CSS;
        document.head.appendChild(style);
        var count = document.createElement('div');
        count.className = 'ch-count';
        count.id = 'ch-count';
        document.body.appendChild(count);
        var bar = document.createElement('div');
        bar.id = 'ch-bar';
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
        var host = $('view-dashboard') ? $('view-dashboard').parentNode : document.body;
        var v = document.createElement('div');
        v.id = 'view-challenge';
        v.className = 'view-section';
        v.innerHTML = '<div style="max-width:1200px;margin:0 auto;width:100%;">' +
            '<h2 style="margin-bottom:1.5rem;font-weight:800;font-size:2rem;">⚔️ Challenge a Friend</h2>' +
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
        if (state === 'waiting') return pageLobby();
        if (state === 'ready') return pageGuestLobby();
        return pageHome(arg);
    }

    function yearModules() {
        var y = '1';
        try { y = localStorage.getItem('medStorm_year') || '1'; } catch (e) { }
        if (y === '2') return ['Endocrine', 'Genital', 'Urinary', 'EGU', 'GIT', 'CNS', 'Communication Step 2', 'Professionalism'];
        if (y === '3') return ['ID1', 'ID2'];
        return ['Terminology', 'Foundation', 'Blood', 'MSK', 'CVS', 'Communication Step 1'];
    }

    function moduleCardsHtml() {
        var mods = yearModules().filter(function (m) {
            try { return !window.checkModuleAccess || window.checkModuleAccess(m); } catch (e) { return true; }
        });
        return mods.map(function (m) {
            return '<div class="module-card" data-chmod="' + esc(m) + '" style="cursor:pointer;">' +
                '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
                '<span style="font-weight:800;font-size:1.05rem;">' + esc(m) + '</span>' +
                '<i class="ri-flashlight-line" style="color:var(--accent);font-size:1.2rem;"></i></div>' +
                '<div style="font-size:.8rem;color:var(--text-gray);margin-top:6px;">Race up to 4 friends on ' + esc(m) + '</div></div>';
        }).join('');
    }

    function pageHome(prefill) {
        page().innerHTML =
            '<div class="ch-card" style="margin-bottom:1.25rem;">' +
            '<div style="font-weight:800;margin-bottom:6px;">Start a race</div>' +
            '<div style="color:var(--text-gray);font-size:.88rem;">Pick a module, then choose the lesson, the number of questions and the time exactly like a normal solve. Send the code to up to 4 friends. Highest score wins; on a tie, the faster time wins.</div>' +
            '</div>' +
            '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:1rem;margin-bottom:1.25rem;">' + moduleCardsHtml() + '</div>' +
            '<div class="ch-card">' +
            '<div style="font-weight:800;margin-bottom:10px;">Join a challenge</div>' +
            '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">' +
            '<input id="ch-code-in" maxlength="8" placeholder="ABC123" autocomplete="off" spellcheck="false" value="' + esc(prefill || '') + '" ' +
            'style="flex:1;min-width:160px;padding:12px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:var(--text-main,#fff);font-weight:800;letter-spacing:.2em;text-align:center;text-transform:uppercase;font-size:1rem;">' +
            '<button class="ch-btn" id="ch-join-go" type="button" style="padding:12px 22px;">Join</button></div>' +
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
        window.__chAllQuestions = true;
        await loadSolvedSet(mod);
        window.__chPoolFilterFn = function (q) { return !inSolved(q); };
        armFlagGuard();
        try {
            if (window.openStartModal) await window.openStartModal(mod, false, null, true);
            else { toast('Could not open the solve screen.', 'error'); window.__chCreating = false; }
        } catch (e) { window.__chCreating = false; }
    }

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
        var photo = '';
        try { photo = await new Promise(function (res) { shrinkPhoto(myPhoto(), res); }); } catch (e) { }
        var cfg = {
            code: code, module: mod, topics: topics || [], count: count, keys: keys || [],
            seed: seed || Math.floor(Math.random() * 2147483000), timeLimit: timeLimit || 0,
            createdAt: Date.now(), hostUid: uid(), hostName: uname(),
            players: [{ uid: uid(), name: uname(), photo: photo }],
            startAt: null, status: 'open',
            hostProg: 0, hostScore: null, hostTotal: null, hostSeconds: null, hostFinishedAt: null
        };
        await setDoc(userRef(uid()), { challenge: cfg }, { merge: true });
        st.code = code; st.role = 'host'; st.cfg = cfg;
        st.started = false; st.finished = false; st.resultShown = false;
        st.joinedSeen = {}; st.lobbyPolls = 0;
        try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'host', at: Date.now() })); } catch (e) { }
        renderPage('waiting');
        lobbyPoll();
    }

    /* ---------------- lobby ---------------- */

    function players() {
        var list = (st.cfg && Array.isArray(st.cfg.players)) ? st.cfg.players.slice() : [];
        if (st.role === 'guest' && !list.some(function (p) { return p.uid === uid(); })) {
            list.push({ uid: uid(), name: uname(), photo: st.myPhotoCache || '' });
        }
        return list;
    }

    function lobbyHtml() {
        var list = players();
        var cards = list.map(function (p) {
            var me = p.uid === uid();
            return '<div class="ch-player' + (me ? ' me' : '') + '">' + avatarHtml(p.photo, p.name, 34) +
                '<div style="min-width:0;"><div class="ch-pname">' + esc(p.name) + (me ? ' (you)' : '') + '</div>' +
                '<div class="ch-psub">' + (p.uid === (st.cfg && st.cfg.hostUid) ? 'Host' : 'Joined') + '</div></div></div>';
        }).join('');
        var slots = '';
        for (var i = list.length; i < MAX_PLAYERS; i++) {
            slots += '<div class="ch-slot"><i class="ri-user-add-line"></i> Waiting…</div>';
        }
        return '<div class="ch-roster">' + cards + slots + '</div>';
    }

    function pageLobby() {
        var c = st.cfg || {};
        page().innerHTML =
            '<div class="ch-card" style="margin-bottom:1.25rem;">' +
            '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;">' +
            '<div><div style="font-weight:800;font-size:1.1rem;">Lobby</div>' +
            '<div style="color:var(--text-gray);font-size:.84rem;margin-top:2px;">' + esc(c.module || '') + ' · ' + (c.count || 0) + ' questions' +
            (c.timeLimit ? ' · ' + fmtDur(c.timeLimit) + ' limit' : ' · no time limit') + '</div></div>' +
            '<div style="text-align:right;font-size:.76rem;color:var(--text-gray);">Players ' + players().length + '/' + MAX_PLAYERS + '</div></div>' +
            '<div class="ch-code">' + esc(st.code) + '</div>' +
            '<div class="ch-link">' + esc(shareLink(st.code)) + '</div>' +
            '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;">' +
            '<button class="ch-btn ghost" id="ch-copy-code" type="button">Copy code</button>' +
            '<button class="ch-btn ghost" id="ch-copy-link" type="button">Copy link</button>' +
            '<button class="ch-btn" id="ch-start" type="button" style="margin-left:auto;">Start the race</button></div>' +
            '<div class="ch-wait"><span class="ch-dot"></span><span id="ch-wait-txt">Waiting for players to join…</span></div>' +
            lobbyHtml() +
            '<div class="ch-err" id="ch-err"></div>' +
            '<div style="margin-top:6px;"><button class="ch-btn ghost" id="ch-cancel" type="button">Cancel challenge</button></div>' +
            '</div>';
        $('ch-copy-code').addEventListener('click', function () { copyText(st.code, 'Code copied'); });
        $('ch-copy-link').addEventListener('click', function () { copyText(shareLink(st.code), 'Link copied'); });
        $('ch-cancel').addEventListener('click', cancelChallenge);
        var sb = $('ch-start');
        if (sb) {
            sb.disabled = players().length < 2;
            sb.addEventListener('click', function () { hostStart(); });
        }
    }

    function pageGuestLobby() {
        var c = st.cfg || {};
        page().innerHTML =
            '<div class="ch-card">' +
            '<div style="font-weight:800;font-size:1.1rem;">You are in</div>' +
            '<div style="color:var(--text-gray);font-size:.86rem;margin:2px 0 12px;">' + esc(c.hostName || 'Host') + ' · ' + esc(c.module || '') +
            ' · ' + (c.count || 0) + ' questions' + (c.timeLimit ? ' · ' + fmtDur(c.timeLimit) + ' limit' : '') + '</div>' +
            lobbyHtml() +
            '<div class="ch-wait"><span class="ch-dot"></span><span id="ch-wait-txt">Waiting for the host to start…</span></div>' +
            '<div class="ch-err" id="ch-err"></div></div>';
    }

    function lobbyPoll(delay) {
        if (st.lobbyTimer) clearTimeout(st.lobbyTimer);
        st.lobbyTimer = setTimeout(async function () {
            if (st.started || !st.code) return;
            st.lobbyPolls++;
            var slow = st.lobbyPolls > LOBBY_MAX_POLLS;
            if (slow && st.lobbyPolls === LOBBY_MAX_POLLS + 1) {
                setWaitText(st.role === 'host' ? 'Still waiting for players…' : 'Still waiting for the host…');
            }
            try {
                if (st.role === 'host') await hostScanJoins();
                else await guestCheckStart();
            } catch (e) { console.warn('[challenge] lobby poll', e); }
            if (st.started) return;
            lobbyPoll(slow ? 60000 : LOBBY_POLL_MS);
        }, delay || LOBBY_POLL_MS);
    }

    async function hostScanJoins() {
        var snap = await getDocs(query(collection(window.db, 'users'), where('challengeGuest.code', '==', st.code), limit(MAX_PLAYERS - 1)));
        var roster = (st.cfg.players || []).slice();
        var changed = false, added = [];
        snap.forEach(function (d) {
            if (d.id === uid()) return;
            var g = d.data().challengeGuest || {};
            if (g.hostUid !== uid()) return;
            if (g.joinedAt && Date.now() - tsMs(g.joinedAt) > EXPIRY_MS) return;
            if (roster.some(function (p) { return p.uid === d.id; })) return;
            if (roster.length >= MAX_PLAYERS) return;
            var p = { uid: d.id, name: g.guestName || 'Player', photo: g.photo || '' };
            roster.push(p); added.push(p); changed = true;
        });
        if (changed) {
            st.cfg.players = roster;
            try { await updateDoc(userRef(uid()), { 'challenge.players': roster }); } catch (e) { }
            added.forEach(function (p) { toast(p.name + ' joined the race'); });
            renderPage('waiting');
        }
    }

    async function guestCheckStart() {
        var snap = await getDoc(userRef(st.cfg.hostUid));
        if (!snap.exists()) return;
        var c = snap.data().challenge || {};
        if (c.code !== st.code) return;
        var changed = JSON.stringify(c.players || []) !== JSON.stringify(st.cfg.players || []);
        st.cfg.players = c.players || st.cfg.players;
        st.cfg.startAt = c.startAt || null;
        if (changed) renderPage('ready');
        if (st.cfg.startAt) beginCountdown(st.cfg.startAt);
    }

    function setWaitText(txt) { var el = $('ch-wait-txt'); if (el) el.textContent = txt; }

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
        clearTimeout(st.lobbyTimer);
        try { await updateDoc(userRef(uid()), { challenge: deleteField() }); } catch (e) { }
        try { localStorage.removeItem('medStorm_ch_active'); } catch (e) { }
        st.code = null; st.role = null; st.cfg = null; st.started = false; st.finished = false;
        renderPage();
        toast('Challenge cancelled');
    }

    async function hostStart() {
        if (players().length < 2) { toast('At least one friend has to join.', 'error'); return; }
        var startAt = Date.now() + START_DELAY_MS;
        try { await updateDoc(userRef(uid()), { 'challenge.startAt': startAt, 'challenge.status': 'live' }); } catch (e) { }
        st.cfg.startAt = startAt;
        beginCountdown(startAt);
    }

    /* ---------------- join ---------------- */

    function withTimeout(p, ms, msg) {
        return Promise.race([p, new Promise(function (_, rj) {
            setTimeout(function () { rj(new Error(msg || 'The connection is slow. Check your internet and try again.')); }, ms);
        })]);
    }

    async function doJoin(rawCode) {
        var code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        var err = $('ch-err');
        if (err) err.textContent = '';
        if (!uid()) { if (err) err.textContent = 'Sign in first, then join.'; return; }
        if (code.length !== 6) { if (err) err.textContent = 'The code is 6 characters.'; return; }
        var btn = $('ch-join-go');
        if (btn) { btn.disabled = true; btn.textContent = 'Joining…'; }
        try {
            var snap = await withTimeout(getDocs(query(collection(window.db, 'users'), where('challenge.code', '==', code), limit(1))), 15000, 'Could not reach the server. Check your internet and tap Join again.');
            if (snap.empty) throw new Error('No challenge with that code. Check it and try again.');
            var hostDoc = snap.docs[0];
            var cfg = hostDoc.data().challenge || {};
            if (cfg.hostUid === uid()) throw new Error('That is your own challenge — send the code to your friends.');
            if (cfg.status === 'done') throw new Error('That challenge has already finished.');
            if ((cfg.players || []).length >= MAX_PLAYERS && !(cfg.players || []).some(function (p) { return p.uid === uid(); }))
                throw new Error('That race is full (5 players).');
            if (cfg.createdAt && Date.now() - cfg.createdAt > EXPIRY_MS) throw new Error('That challenge has expired.');

            var photo = '';
            try { photo = await new Promise(function (res) { shrinkPhoto(myPhoto(), res); }); } catch (e) { }
            st.myPhotoCache = photo;
            await withTimeout(updateDoc(userRef(uid()), {
                challengeGuest: {
                    code: code, hostUid: cfg.hostUid || hostDoc.id, hostName: cfg.hostName || 'Host',
                    guestName: uname(), photo: photo, module: cfg.module, count: cfg.count,
                    joinedAt: serverTimestamp(), status: 'solving', prog: 0,
                    guestScore: null, guestTotal: null, guestSeconds: null, guestFinishedAt: null
                }
            }), 20000, 'The server is not answering. Check your internet and tap Join again.');
            st.code = code; st.role = 'guest'; st.cfg = cfg;
            st.started = false; st.finished = false; st.resultShown = false;
            try { localStorage.setItem('medStorm_ch_active', JSON.stringify({ code: code, role: 'guest', at: Date.now() })); } catch (e) { }
            renderPage('ready');
            if (cfg.startAt) beginCountdown(cfg.startAt);
            else lobbyPoll();
        } catch (e) {
            if (err) err.textContent = errText(e);
            if (btn) { btn.disabled = false; btn.textContent = 'Join'; }
        }
    }

    /* ---------------- countdown + exam ---------------- */

    function beginCountdown(startAt) {
        if (st.started || st.counting) return;
        st.counting = true;
        clearTimeout(st.lobbyTimer);
        var box = $('ch-count');
        if (!box) { startExam(); return; }
        box.classList.add('active');
        var tick = function () {
            var left = startAt - Date.now();
            if (left <= 0) {
                clearInterval(iv);
                st.countIv = null;
                box.classList.remove('active');
                st.counting = false;
                startExam();
                return;
            }
            box.textContent = String(Math.ceil(left / 1000));
        };
        tick();
        var iv = setInterval(tick, 100);
        st.countIv = iv;
        st.timers.push(iv);
    }

    function failStart(msg) {
        st.started = false;
        st.starting = false;
        if (st.countIv) { clearInterval(st.countIv); st.countIv = null; }
        st.counting = false;
        toast(msg, 'error');
        if (st.role !== 'guest' || !st.cfg) return;
        var host = page();
        if (!host) return;
        var w = $('ch-wait-txt');
        if (w) w.textContent = msg;
        if ($('ch-retry')) return;
        var wrap = document.createElement('div');
        wrap.id = 'ch-retry';
        wrap.style.cssText = 'text-align:center;margin:16px 0 4px;';
        var b = document.createElement('button');
        b.className = 'ch-btn';
        b.type = 'button';
        b.textContent = 'Start now';
        b.onclick = function () { wrap.remove(); startExam(); };
        wrap.appendChild(b);
        host.appendChild(wrap);
    }

    async function startExam() {
        if (st.started || st.starting || !st.cfg) return;
        st.starting = true;
        var c = st.cfg, mod = c.module;
        try {
            if (!st.solved) { try { await loadSolvedSet(mod); } catch (e) { } }
            var ok = false;
            for (var a = 0; a < 3 && !ok; a++) {
                ok = await ensureModule(mod);
                if (!ok) await new Promise(function (r) { setTimeout(r, 700); });
            }
            if (!ok) { st.starting = false; failStart('Could not load the questions. Tap start to retry.'); return; }
            var qs = resolveKeys(mod, c);
            if (!qs.length) {
                try { if (window.fetchSingleModuleFromDB) await window.fetchSingleModuleFromDB(mod, true); } catch (e) { }
                qs = resolveKeys(mod, c);
            }
            if (!qs.length) { st.starting = false; failStart('No questions available for this challenge.'); return; }
            var S = window._getInternalSession ? window._getInternalSession() : null;
            for (var b = 0; b < 10 && !S; b++) {
                await new Promise(function (r) { setTimeout(r, 250); });
                S = window._getInternalSession ? window._getInternalSession() : null;
            }
            if (!S) { st.starting = false; failStart('The quiz screen is not ready. Tap start to retry.'); return; }

            st.started = true;
            st.starting = false;
            st.startedAt = Date.now();
        st.finished = false;
        st.resultShown = false;
        st.myTotal = qs.length;
        st.lastProgSent = -1;

        S.module = mod;
        S.mode = 'normal';
        S.quizMode = 'exam';
        S.selectedSubtopics = (c.topics || []).slice();
        S.settings = { count: qs.length, time: c.timeLimit || 0 };
        S.examId = null; S.resumingId = null; S.isSinglePreview = false; S.isChallenge = true;
        S.queue = qs;
        S.answers = new Array(qs.length).fill(null);
        S.questionTimes = new Array(qs.length).fill(0);
        S.examTimeLeft = c.timeLimit || 0;
        S.index = 0; S.score = 0; S.reviewing = false;
        S.flags = []; S.eliminated = {}; S.drawings = {}; S.highlights = {};

        document.body.removeAttribute('data-mode');
        document.body.classList.add('focus-mode', 'ch-mode');
        document.querySelectorAll('.view-section').forEach(function (el) { el.classList.remove('active'); el.style.display = 'none'; });
        var quizView = $('view-quiz');
        if (quizView) { quizView.style.display = 'flex'; quizView.classList.add('active'); }
        try { if (window.clearQuizCanvas) window.clearQuizCanvas(); } catch (e) { }
        if (window.startSession) window.startSession();
        if (c.timeLimit > 0 && window.startExamTimer) window.startExamTimer();
        if (window.loadQuestion) window.loadQuestion();
        var old = $('ch-result'); if (old) old.remove();
        renderBar();
        try { await refreshBoard(); renderBar(); } catch (e) { }
        boardPoll();
        } catch (e) {
            console.warn('[challenge] start', e);
            failStart('Could not start the challenge. Tap start to retry.');
        }
    }

    /* ---------------- board ---------------- */

    function myAnswered() {
        var S = window._getInternalSession ? window._getInternalSession() : null;
        if (!S || !Array.isArray(S.answers)) return 0;
        return S.answers.filter(function (a) { return a !== null && a !== -1; }).length;
    }

    function boardRows() {
        // my own row is always live and local
        var rows = players().map(function (p) {
            var me = p.uid === uid();
            var b = st.board.filter(function (x) { return x.uid === p.uid; })[0] || {};
            var prog = me ? (st.finished ? st.myTotal : myAnswered()) : (b.prog || 0);
            var score = me ? st.myScore : b.score;
            var done = me ? st.finished : !!b.done;
            return { uid: p.uid, name: p.name, photo: p.photo, prog: prog, score: score, done: done, me: me, isHost: p.uid === (st.cfg && st.cfg.hostUid) };
        });
        return rows;
    }

    function renderBar() {
        var bar = $('ch-bar');
        if (!bar) return;
        if (!bar.__chTap) {
            bar.__chTap = true;
            bar.style.cursor = 'pointer';
            bar.title = 'Tap to refresh the live board';
            bar.addEventListener('click', async function () {
                if (bar.__chBusy) return;
                bar.__chBusy = true;
                try { await refreshBoard(); renderBar(); } catch (e) { }
                bar.__chBusy = false;
            });
        }
        var total = st.myTotal || (st.cfg && st.cfg.count) || 0;
        var rows = boardRows();
        rows.sort(function (a, b) { return (b.done ? 1 : 0) - (a.done ? 1 : 0) || (b.prog || 0) - (a.prog || 0); });
        document.documentElement.style.setProperty('--ch-bar-h', (bar.offsetHeight + 12) + 'px');
        bar.innerHTML = rows.map(function (r) {
            var pct = total ? Math.min(100, Math.round((r.prog || 0) / total * 100)) : 0;
            return '<div class="ch-brow' + (r.me ? ' me' : '') + (r.done ? ' done' : '') + '">' +
                (r.photo ? '<img class="ch-av" src="' + esc(r.photo) + '" alt="">' : '<span class="ch-av" style="display:inline-flex;align-items:center;justify-content:center;background:#10B981;color:#fff;font-size:8px;font-weight:800;">' + esc(initials(r.name)) + '</span>') +
                '<span class="ch-bname">' + esc(r.name) + (r.me ? ' (you)' : '') + '</span>' +
                '<span class="ch-track"><span class="ch-fill" style="width:' + pct + '%"></span></span>' +
                '<span class="ch-bnum">' + (r.done ? ('✓ ' + (r.score == null ? '' : r.score)) : ((r.prog || 0) + '/' + total)) + '</span></div>';
        }).join('');
    }

    function boardPoll() {
        if (st.boardTimer) clearTimeout(st.boardTimer);
        st.boardTimer = setTimeout(async function () {
            if (!st.started || !st.code) return;
            if (++st.boardPolls > BOARD_MAX_POLLS) return;
            try { await refreshBoard(); } catch (e) { }
            renderBar();
            if (st.finished && !st.resultShown) renderResult();
            if (st.started && !st.finished) boardPoll();
            else if (st.finished && !allDone()) boardPoll();
        }, BOARD_POLL_MS);
    }

    async function refreshBoard() {
        var out = [];
        var hostUid = st.cfg.hostUid;
        // the host's own row lives in the host document's challenge object
        if (st.role !== 'host') {
            try {
                var hs = await getDoc(userRef(hostUid));
                if (hs.exists()) {
                    var h = hs.data().challenge || {};
                    st.cfg.players = h.players || st.cfg.players;
                    st.cfg.startAt = h.startAt || st.cfg.startAt;
                    out.push({ uid: hostUid, prog: h.hostProg || 0, score: h.hostScore, done: h.hostFinishedAt != null,
                        seconds: h.hostSeconds != null ? h.hostSeconds : null, at: h.hostFinishedAt != null ? tsMs(h.hostFinishedAt) : null });
                }
            } catch (e) { }
        } else {
            out.push({ uid: uid(), prog: st.finished ? st.myTotal : myAnswered(), score: st.myScore, done: st.finished });
        }
        var others = players().filter(function (p) { return p.uid !== uid() && p.uid !== hostUid; });
        for (var i = 0; i < others.length; i++) {
            try {
                var s = await getDoc(userRef(others[i].uid));
                if (s.exists()) {
                    var g = s.data().challengeGuest || {};
                    if (g.code === st.code) out.push({ uid: others[i].uid, prog: g.prog || 0, score: g.guestScore, done: g.guestFinishedAt != null,
                        seconds: g.guestSeconds != null ? g.guestSeconds : null, at: g.guestFinishedAt != null ? tsMs(g.guestFinishedAt) : null });
                }
            } catch (e) { }
        }
        st.board = out;
    }

    function allDone() {
        var rows = boardRows();
        return rows.every(function (r) { return r.done; });
    }

    /* ---------------- progress + finish ---------------- */

    function trackProgress() {
        if (!st.started || st.finished) return;
        var answered = myAnswered();
        var total = st.myTotal || 1;
        var pct = answered / total;
        var marks = [0.34, 0.67];
        var idx = pct >= marks[1] ? 2 : (pct >= marks[0] ? 1 : 0);
        if (idx > (st.progMark || 0)) {
            st.progMark = idx;
            writeProgress(answered);
        }
    }

    function writeProgress(answered) {
        var patch = {};
        if (st.role === 'host') patch['challenge.hostProg'] = answered;
        else patch['challengeGuest.prog'] = answered;
        updateDoc(userRef(uid()), patch).catch(function () { });
    }

    async function submitResult(score, total, seconds) {
        st.finished = true;
        st.myScore = score; st.myTotal = total; st.mySeconds = seconds;
        renderBar();
        var patch = {};
        try {
            var S = window._getInternalSession ? window._getInternalSession() : null;
            var mod = st.cfg && st.cfg.module;
            if (S && mod && Array.isArray(S.queue) && Array.isArray(S.answers)) {
                var mine = st.solved ? Array.from(st.solved) : [];
                var seen = {}; mine.forEach(function (k) { seen[k] = 1; });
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
                'challenge.status': 'done', 'challenge.hostScore': score, 'challenge.hostTotal': total,
                'challenge.hostSeconds': Math.round(seconds || 0), 'challenge.hostProg': total,
                'challenge.hostFinishedAt': serverTimestamp()
            });
        } else {
            Object.assign(patch, {
                'challengeGuest.status': 'done', 'challengeGuest.guestScore': score,
                'challengeGuest.guestTotal': total, 'challengeGuest.guestSeconds': Math.round(seconds || 0),
                'challengeGuest.prog': total, 'challengeGuest.guestFinishedAt': serverTimestamp()
            });
        }
        try { await updateDoc(userRef(uid()), patch); } catch (e) { console.warn('[challenge] result write failed', e); }
        try {
            var mine = await getDoc(userRef(uid()));
            var md = mine.exists() ? mine.data() : {};
            st.myAt = st.role === 'host' ? tsMs((md.challenge || {}).hostFinishedAt) : tsMs((md.challengeGuest || {}).guestFinishedAt);
        } catch (e) { }
        renderResult();
        finishPoll(FINISH_POLL_TRIES);
    }

    function finishPoll(triesLeft) {
        if (st.finishTimer) clearTimeout(st.finishTimer);
        st.finishTimer = setTimeout(async function () {
            try { await refreshBoard(); } catch (e) { }
            renderBar();
            renderResult();
            if (!allDone() && triesLeft > 0) finishPoll(triesLeft - 1);
        }, FINISH_POLL_MS);
    }

    /* ---------------- hall of fame ---------------- */

    function ranked() {
        var rows = boardRows().map(function (r) {
            var b = st.board.filter(function (x) { return x.uid === r.uid; })[0] || {};
            var secs = r.me ? st.mySeconds : b.seconds;
            var at = r.me ? st.myAt : b.at;
            return { uid: r.uid, name: r.name, photo: r.photo, me: r.me, done: r.done, score: r.score == null ? null : r.score, total: st.myTotal, secs: secs, at: at };
        });
        rows.sort(function (a, b) {
            if ((b.score == null ? -1 : b.score) !== (a.score == null ? -1 : a.score)) return (b.score == null ? -1 : b.score) - (a.score == null ? -1 : a.score);
            if (a.secs != null && b.secs != null && a.secs !== b.secs) return a.secs - b.secs;
            if (a.at && b.at && a.at !== b.at) return a.at - b.at;
            return 0;
        });
        return rows;
    }

    function renderResult() {
        if (!st.cfg) return;
        var resultsView = $('view-results');
        if (!resultsView) return;
        var box = $('ch-result');
        if (!box) {
            box = document.createElement('div');
            box.id = 'ch-result';
            box.className = 'ch-hof';
            var anchor = resultsView.querySelector('.results-container');
            if (anchor) anchor.insertBefore(box, anchor.querySelector('.score-ring') || anchor.firstChild);
            else resultsView.appendChild(box);
        }
        var rows = ranked();
        var doneCount = rows.filter(function (r) { return r.done; }).length;
        var winners = rows.filter(function (r) { return r.done; });
        var top = winners[0];
        var meRow = rows.filter(function (r) { return r.me; })[0] || {};
        var myRank = rows.indexOf(meRow) + 1;

        var head, sub;
        if (doneCount < rows.length) {
            head = '⏳ Waiting for the rest…';
            sub = doneCount + ' of ' + rows.length + ' finished · your position ' + myRank;
        } else if (top) {
            if (top.me) { head = '🏆 You win!'; }
            else { head = '🏆 ' + esc(top.name) + ' wins'; }
            sub = 'Highest score wins · on a tie, the faster time wins';
        } else {
            head = 'Race over'; sub = '';
        }

        var pod = '';
        var top3 = rows.slice(0, 3);
        var order = [1, 0, 2]; // 2nd, 1st, 3rd
        if (top3.length >= 2) {
            pod = '<div class="ch-podium">' + order.map(function (i) {
                var r = top3[i];
                if (!r) return '';
                var cls = i === 0 ? 'p1' : (i === 1 ? 'p2' : 'p3');
                return '<div class="ch-pod ' + cls + '">' + (i === 0 ? '<div class="ch-crown">👑</div>' : '') +
                    '<div class="ch-pod-rank">#' + (i + 1) + '</div>' +
                    avatarHtml(r.photo, r.name, i === 0 ? 56 : 44) +
                    '<div class="ch-pod-name">' + esc(r.name) + (r.me ? ' (you)' : '') + '</div>' +
                    '<div class="ch-pod-score">' + (r.done ? (r.score + '/' + (r.total || '?')) : '…') + '</div>' +
                    '<div class="ch-pod-time">' + (r.secs != null ? fmtDur(r.secs) : '') + '</div></div>';
            }).join('') + '</div>';
        }
        var rest = rows.slice(top3.length).map(function (r, i) {
            return '<div class="ch-hof-row' + (r.me ? ' me' : '') + '">' +
                '<span class="ch-hof-rank">' + (i + 4) + '</span>' + avatarHtml(r.photo, r.name, 28) +
                '<span class="ch-hof-name">' + esc(r.name) + (r.me ? ' (you)' : '') + '</span>' +
                '<span class="ch-hof-score">' + (r.done ? (r.score + '/' + (r.total || '?')) : '…') + '</span>' +
                '<span class="ch-hof-time">' + (r.secs != null ? fmtDur(r.secs) : '') + '</span></div>';
        }).join('');

        box.innerHTML = '<h3>' + head + '</h3><div class="ch-hof-sub">' + sub + '</div>' + pod + rest;

        if (!st.resultShown && doneCount === rows.length && top && top.me && window.confetti) {
            try { confetti({ particleCount: 140, spread: 80, origin: { y: .5 } }); } catch (e) { }
        }
        if (doneCount === rows.length) st.resultShown = true;
        var bar = $('ch-bar'); if (bar) bar.style.display = 'none';
    }

    /* ---------------- hooks ---------------- */

    function hook() {
        if (window.__chHooked) return;
        window.__chHooked = true;

        var origFinish = window.finishQuiz;
        if (typeof origFinish === 'function') {
            window.finishQuiz = function () {
                var S = window._getInternalSession ? window._getInternalSession() : null;
                var mine = !!(st.started && !st.finished && S && S.isChallenge && !S.reviewing);
                var r = origFinish.apply(this, arguments);
                if (mine) submitResult(S.score, S.queue.length, st.startedAt ? (Date.now() - st.startedAt) / 1000 : 0);
                return r;
            };
        }
        var origAnswer = window.handleAnswer;
        if (typeof origAnswer === 'function') {
            window.handleAnswer = function () {
                var r = origAnswer.apply(this, arguments);
                try { if (st.started && !st.finished) { renderBar(); trackProgress(); } } catch (e) { }
                return r;
            };
        }
        var origExit = window.exitQuiz;
        if (typeof origExit === 'function') {
            window.exitQuiz = function () { document.body.classList.remove('ch-mode'); return origExit.apply(this, arguments); };
        }
        var origSwitch = window.switchMode;
        if (typeof origSwitch === 'function') {
            window.switchMode = function (mode) {
                document.body.classList.remove('ch-mode');
                if (mode === 'challenge') { try { origSwitch.call(this, 'dashboard'); } catch (e) { } showChallengeView(); return; }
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
                if (input) input.value = code;
            };
            show();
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
                    showChallengeView(); renderPage('waiting'); lobbyPoll();
                } else if (info.role === 'guest') {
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
