/* Турнірна сітка: спільний код для сервера, застосунку і програми в клубі.
   Стан: {at,ct,de,cons,players:[{id,name,off,del,t}],slots:null|[id|'-'],res:{матч:{a,b,w,t}},on:[матч на приставці],end}
   Усе інше (хто з ким, хто вибув, призери) рахується зі стану. Два пристрої зливають свої зміни через merge. */
const TOUR = (function () {
  const empty = () => ({ at: 0, ct: 0, de: true, cons: 2, players: [], slots: null, res: {}, on: [], end: 0 });
  const pick = (T) => { const o = {}; for (const k of Object.keys(empty())) o[k] = T[k] === undefined ? empty()[k] : T[k]; return JSON.parse(JSON.stringify(o)); };
  const live = (T) => T.players.filter((p) => !p.del);
  const alive = (T) => T.players.filter((p) => !p.del && !p.off);
  const rnd = (n) => { const c = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : require('crypto').webcrypto; const r = new Uint32Array(1); c.getRandomValues(r); return r[0] % n; };
  const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  // W — верхня сітка, L — нижня (програли один раз), F — фінал, T — матч за 3 місце
  function plan(S, de) {
    const k = Math.log2(S), M = [], add = (id, r, a, b, t) => M.push({ id, r, a, b, t });
    const W = (r) => { for (let i = 0; i < S >> r; i++) add(`W${r}.${i}`, r, r === 1 ? ['P', 2 * i] : ['W', `W${r - 1}.${2 * i}`], r === 1 ? ['P', 2 * i + 1] : ['W', `W${r - 1}.${2 * i + 1}`], 'W'); };
    if (!de || S < 4) {
      for (let r = 1; r < k; r++) W(r);
      if (k > 1) { add('T', k, ['L', `W${k - 1}.0`], ['L', `W${k - 1}.1`], 'T'); add('F', k, ['W', `W${k - 1}.0`], ['W', `W${k - 1}.1`], 'F'); } else add('F', 1, ['P', 0], ['P', 1], 'F');
      return M;
    }
    const L = (r) => { const c = S >> (2 + ((r - 1) >> 1)); for (let i = 0; i < c; i++) {
      if (r === 1) add(`L1.${i}`, 1, ['L', `W1.${2 * i}`], ['L', `W1.${2 * i + 1}`], 'L');
      else if (r % 2 === 0) add(`L${r}.${i}`, r, ['W', `L${r - 1}.${i}`], ['L', `W${r / 2 + 1}.${c - 1 - i}`], 'L');
      else add(`L${r}.${i}`, r, ['W', `L${r - 1}.${2 * i}`], ['W', `L${r - 1}.${2 * i + 1}`], 'L'); } };
    W(1); L(1); for (let r = 2; r <= k; r++) { W(r); L(2 * r - 2); if (r < k) L(2 * r - 1); }
    add('F', k + 1, ['W', `W${k}.0`], ['W', `L${2 * k - 2}.0`], 'F'); return M;
  }
  function calc(T) {
    if (!T.slots) return { M: [], X: {}, ready: [], done: false };
    const M = plan(T.slots.length, T.de), X = {}; let num = 0;
    const get = ([t, v]) => (t === 'P' ? T.slots[v] : t === 'W' ? X[v].win : X[v].lose);
    for (const m of M) {
      m.pa = get(m.a); m.pb = get(m.b); m.win = m.lose = null;
      if (m.pa && m.pb && (m.pa === '-' || m.pb === '-')) { m.bye = 1; m.win = m.pa === '-' ? m.pb : m.pa; m.lose = '-'; }
      else { m.n = ++num; const r = T.res[m.id]; if (m.pa && m.pb && r && r.a === m.pa && r.b === m.pb && (r.w === m.pa || r.w === m.pb)) { m.win = r.w; m.lose = r.w === m.pa ? m.pb : m.pa; m.set = 1; } }
      X[m.id] = m;
    }
    const F = X.F, k = Math.log2(T.slots.length), third = X.T ? X.T.win : T.de && k >= 2 ? X[`L${2 * k - 2}.0`].lose : null;
    return { M, X, k, ready: M.filter((m) => !m.bye && !m.win && m.pa && m.pb), done: !!F.win && !(X.T && !X.T.win), first: F.win, second: F.lose, third: third === '-' ? null : third };
  }
  // хто на якій приставці: поки матч не закінчився, пара лишається на місці
  function now(T, C) {
    const on = (T.on || []).slice(0, T.cons).map((id) => C.ready.find((m) => m.id === id) || null); while (on.length < T.cons) on.push(null);
    C.ready.forEach((m) => { if (on.includes(m)) return; const k = on.indexOf(null); if (k >= 0) on[k] = m; });
    T.on = on.map((m) => (m ? m.id : null)); return on;
  }
  const next = (T, C, on) => C.ready.filter((m) => !on.includes(m)).slice(0, 2);
  const src = (s, X) => { const m = X[s[1]]; return m && m.n && !m.bye ? (s[0] === 'W' ? 'переможець ' : 'програв ') + m.n : ''; };
  // злиття змін двох пристроїв: новіше жеребкування важливіше, у межах одного — для кожного матчу остання відмітка
  function merge(A, B) {
    A = pick(A); B = pick(B); if (A.at !== B.at) return A.at > B.at ? A : B;
    if (B.ct > A.ct) { A.ct = B.ct; A.de = B.de; A.cons = B.cons; }
    for (const p of B.players) { const q = A.players.find((x) => x.id === p.id); if (!q) A.players.push(p); else if ((p.t || 0) > (q.t || 0) || ((p.t || 0) === (q.t || 0) && JSON.stringify(p) > JSON.stringify(q))) Object.assign(q, { off: false, del: false }, p); }
    for (const k in B.res) { const x = A.res[k], y = B.res[k], v = (r) => [r.a, r.b, r.w].join(); if (!x || y.t > x.t || (y.t === x.t && v(y) > v(x))) A.res[k] = y; }
    A.slots = A.slots || B.slots; A.end = Math.max(A.end || 0, B.end || 0); return A;
  }
  const uname = (T, n) => { n = String(n).trim().slice(0, 30); let k = 2, x = n; while (live(T).some((p) => p.name.toLowerCase() === x.toLowerCase())) x = n + ' ' + k++; return x; };
  const later = (t) => Math.max(Date.now(), (t || 0) + 1);
  const op = {
    off(T, id) { const p = T.players.find((x) => x.id === id); if (p && !T.slots) { p.off = !p.off; p.t = later(p.t); } },
    del(T, id) { const p = T.players.find((x) => x.id === id); if (p && !T.slots) { p.del = true; p.t = later(p.t); } },
    add(T, name) { name = String(name || '').trim(); if (!name || T.slots) return; let id; do id = 'm' + Date.now().toString(36) + rnd(4294967295).toString(36); while (T.players.some((p) => p.id === id)); T.players.push({ id, name: uname(T, name), off: false, del: false, t: Date.now() }); },
    cfg(T, o) { if (T.slots) return; if ('de' in o) T.de = !!o.de; if (o.cons) T.cons = +o.cons; T.ct = later(T.ct); },
    // жереб: гравці навмання; порожні місця — в різних парах і теж навмання
    go(T) { const A = shuffle(alive(T).map((p) => p.id)), n = A.length; if (n < 3 || n > 16) return false; const S = 2 ** Math.ceil(Math.log2(n)), P = Array.from({ length: S / 2 }, () => [A.pop()]);
      shuffle(P.map((_, i) => i)).forEach((i) => P[i].push(A.length ? A.pop() : '-')); T.slots = P.flat(); T.res = {}; T.on = []; T.end = 0; T.at = later(T.at); return true; },
    redo(T) { T.slots = null; T.res = {}; T.on = []; T.end = 0; T.at = later(T.at); },
    win(T, mid, pid) { const m = calc(T).X[mid]; if (!m || m.bye || !m.pa || !m.pb || (pid !== m.pa && pid !== m.pb)) return null; const w = m.win === pid ? null : pid, r = T.res[mid]; T.res[mid] = { a: m.pa, b: m.pb, w, t: later(r && r.t) }; return { m, w, l: pid === m.pa ? m.pb : m.pa }; }
  };
  const games = (n, de) => (de ? 2 * n - 2 : n === 3 ? 2 : n);
  const mins = (n, T) => Math.ceil(games(n, T.de) / Math.min(T.cons, Math.max(1, n >> 1)) * 12);
  const word = (m) => (m % 10 === 1 && m % 100 !== 11 ? 'матч' : m % 10 > 1 && m % 10 < 5 && (m % 100 < 12 || m % 100 > 14) ? 'матчі' : 'матчів');
  // перевірка стану, що прийшов з мережі
  function clean(o) {
    const E = empty(); if (!o || typeof o !== 'object') return E; const id = (v) => (typeof v === 'string' && /^[\w-]{1,24}$/.test(v) ? v : null), max = Date.now() + 864e5, ts = (v) => Math.min(max, Math.max(0, Math.floor(Number(v) || 0)));
    E.at = ts(o.at); E.ct = ts(o.ct); E.de = o.de !== false; E.cons = Math.min(4, Math.max(1, Math.floor(Number(o.cons) || 2))); E.end = ts(o.end);
    for (const p of (Array.isArray(o.players) ? o.players : []).slice(0, 60)) { const i = id(p && p.id); if (!i || E.players.some((x) => x.id === i)) continue; E.players.push({ id: i, name: String(p.name || '?').replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 34), off: !!p.off, del: !!p.del, t: ts(p.t) }); }
    if (Array.isArray(o.slots) && [2, 4, 8, 16].includes(o.slots.length) && o.slots.every((x) => x === '-' || E.players.some((p) => p.id === x))) E.slots = o.slots.slice();
    if (E.slots) for (const k of Object.keys(o.res && typeof o.res === 'object' ? o.res : {}).slice(0, 40)) { const r = o.res[k]; if (/^(?:[WL]\d\.\d|F|T)$/.test(k) && r && id(r.a) && id(r.b)) E.res[k] = { a: r.a, b: r.b, w: id(r.w), t: ts(r.t) }; }
    return E;
  }
  return { empty, pick, live, alive, plan, calc, now, next, src, merge, uname, op, games, mins, word, clean };
})();
if (typeof module !== 'undefined') module.exports = TOUR;
