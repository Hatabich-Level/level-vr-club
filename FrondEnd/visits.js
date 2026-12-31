// =============================================
// 👀 ВІДВІДУВАЧІ САЙТУ
// 1) рахує заходи: без імен, IP і номерів. У браузері лежить лише дата останнього заходу,
//    щоб одну людину за день порахувати один раз;
// 2) drawVisits(box, load) малює віджет в адмінці сайту й застосунку
// =============================================
(() => {
    const API = 'https://level-vr-club.onrender.com', DAY = 'levelDay', SKIP = 'levelNoCount';
    const get = (k) => { try { return localStorage.getItem(k) || ''; } catch (e) { return null; } };
    const put = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* приватний режим */ } };
    // Випадковий номер вкладки, щоб знати, скільки людей на сайті зараз. Зникає разом із вкладкою, на сервері не зберігається
    let id = '';
    try { id = sessionStorage.getItem('levelTab') || ''; } catch (e) { /* приватний режим */ }
    if (!id) { id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join(''); try { sessionStorage.setItem('levelTab', id); } catch (e) { /* приватний режим */ } }
    const page = (location.pathname.split('/').pop() || 'index').replace(/\.html$/, '');

    async function send(ping) {
        if (navigator.webdriver || get(SKIP)) return;
        const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }), was = get(DAY), body = { id, page, ping: !!ping };
        let from = '';
        try { from = document.referrer ? new URL(document.referrer).hostname : ''; } catch (e) { /* дивна адреса */ }
        if (!ping) {
            const q = new URLSearchParams(location.search);
            body.from = from === location.hostname ? '' : from;
            body.mark = q.has('fbclid') ? 'facebook' : q.has('igsh') || q.has('igshid') ? 'instagram' : q.has('gclid') ? 'google' : (q.get('utm_source') || '').slice(0, 40);
        }
        // Сховище вимкнене — новою людиною вважаємо лише того, хто прийшов не з нашої ж сторінки
        body.first = was === null ? !ping && from !== location.hostname : was !== day;
        const t = get('levelAuthToken');
        try {
            const r = await fetch(API + '/api/visit', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: JSON.stringify(body) });
            const j = await r.json();
            if (j.skip) put(SKIP, '1'); // адміністратора клубу не рахуємо
            else if (j.success && body.first) put(DAY, day);
        } catch (e) { /* немає зв'язку — не заважаємо сторінці */ }
    }
    // Лічильник не має гальмувати відкриття сторінки
    const begin = () => setTimeout(() => { send(); setInterval(() => { if (!document.hidden) send(true); }, 60000); }, 1500);
    document.readyState === 'complete' ? begin() : window.addEventListener('load', begin);

    /* --- віджет --- */
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const SRC = { google: 'Google', instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', telegram: 'Telegram', youtube: 'YouTube', viber: 'Viber', other: 'Інші сайти', direct: 'Напряму або за посиланням' };
    const PAGE = { index: 'Головна', games: 'Ігри', birthday: 'День народження', account: 'Кабінет', app: 'Застосунок', privacy: 'Конфіденційність', 'delete-account': 'Видалення акаунта' };
    const word = (n, a, b, c) => (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? b : c);
    const ppl = (n) => word(n, 'людина', 'людини', 'людей');
    const dm = (d) => d.slice(8) + '.' + d.slice(5, 7);
    const OPEN = 'levelVisitsOpen';

    function css() {
        if (document.getElementById('vz-css')) return;
        const s = el('style'); s.id = 'vz-css';
        s.textContent = `.vz{box-sizing:border-box;width:100%;padding:16px 20px;background:#0c0c0c;border:1px solid #333;border-left:3px solid #42BFDD;color:#fff;font-size:15px;line-height:1.4;text-align:left}
.vz *{box-sizing:border-box}.vz-top{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:6px 22px;align-items:end}
.vz h3{grid-column:1/-1;display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 14px;margin:0;font:600 14px/1.4 inherit;font-family:inherit;color:#A9B4BC;text-transform:none;letter-spacing:0}
.vz .on{color:#6ff0b4;font-weight:600}.vz .on::before{content:'';display:inline-block;width:8px;height:8px;margin-right:7px;border-radius:50%;background:#2ef08f}
.vz-num b{display:block;font-size:40px;line-height:1;color:#fff}.vz-num span{font-size:14px;color:#A9B4BC}
.vz-bars{display:flex;align-items:flex-end;gap:2px;height:56px;max-width:420px}
.vz-bars button{flex:1 1 0;min-width:0;height:100%;display:flex;align-items:flex-end;justify-content:center;padding:0;border:0;background:none;cursor:pointer}
.vz-bars i{display:block;width:100%;max-width:24px;min-height:2px;background:#42BFDD;border-radius:4px 4px 0 0}.vz-bars i.no{background:#333}
.vz-bars button:hover i,.vz-bars button.sel i{background:#FCEAD6}.vz button:focus-visible{outline:2px solid #FCEAD6;outline-offset:1px}
.vz-more{min-height:40px;padding:0 14px;border:1px solid #2A3A42;background:none;color:#fff;font:inherit;font-size:14px;cursor:pointer}.vz-more:hover{border-color:#42BFDD}
.vz-say{margin:8px 0 0;font-size:14px;color:#A9B4BC;min-height:20px}
.vz-in{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:18px 32px;margin-top:14px;padding-top:14px;border-top:1px solid #222}
.vz-in h4{margin:0 0 8px;font-size:15px;font-weight:700;color:#fff}.vz-rows{display:grid;grid-template-columns:minmax(0,auto) minmax(40px,1fr) auto;gap:8px 12px;align-items:center;font-size:14px;color:#ddd}
.vz-rows i{display:block;height:12px;min-width:2px;background:#42BFDD;border-radius:0 4px 4px 0}.vz-rows b{text-align:right;color:#fff}
.vz-hint{grid-column:1/-1;margin:0;font-size:13px;color:#A9B4BC}
@media (max-width:600px){.vz{padding:14px 16px}.vz-top{grid-template-columns:auto minmax(0,1fr);gap:8px 16px}.vz-more{grid-column:1/-1;min-height:44px}}`;
        document.head.appendChild(s);
    }
    function rows(title, list, names) {
        const w = el('div'), g = el('div', 'vz-rows'), max = Math.max(1, ...list.map((x) => x.n));
        w.appendChild(el('h4', '', title));
        list.forEach((x) => { const c = el('div'), i = el('i'); i.style.width = x.n / max * 100 + '%'; c.appendChild(i); g.append(el('span', '', names[x.k] || x.k), c, el('b', '', String(x.n))); });
        w.appendChild(list.length ? g : el('p', 'vz-hint', 'Поки порожньо.'));
        return w;
    }
    function paint(box, j) {
        const top = el('div', 'vz-top'), h = el('h3'), num = el('div', 'vz-num'), bars = el('div', 'vz-bars'), say = el('p', 'vz-say'), more = el('button', 'vz-more'), inn = el('div', 'vz-in');
        const max = Math.max(1, ...j.days.map((d) => d.n || 0)), sum = (n) => j.days.slice(-n).reduce((a, d) => a + (d.n || 0), 0), y = j.days[j.days.length - 2];
        h.append(el('span', '', 'Відвідувачі сайту'), el('span', j.now ? 'on' : '', j.now ? `Зараз на сайті: ${j.now}` : 'Зараз на сайті нікого'));
        num.append(el('b', '', String(j.today)), el('span', '', ppl(j.today) + ' сьогодні'));
        const total = [y.n === null ? '' : `Вчора ${y.n}`, `за 7 днів ${sum(7)}`, `за 30 днів ${sum(30)}`].filter(Boolean).join(' · ');
        const text = total[0].toUpperCase() + total.slice(1);
        say.textContent = text; say.setAttribute('role', 'status');
        j.days.slice(-14).forEach((d) => {
            const b = el('button'), i = el('i', d.n === null ? 'no' : ''), t = `${dm(d.d)}: ` + (d.n === null ? 'ще не рахували' : `${d.n} ${ppl(d.n)}`);
            b.type = 'button'; b.title = t; b.setAttribute('aria-label', t); i.style.height = (d.n || 0) / max * 100 + '%'; b.appendChild(i);
            b.onclick = () => { const was = b.classList.contains('sel'); bars.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel')); if (!was) b.classList.add('sel'); say.textContent = was ? text : t; };
            bars.appendChild(b);
        });
        more.type = 'button';
        const fold = (on) => { inn.style.display = on ? '' : 'none'; more.textContent = on ? 'Згорнути' : 'Докладніше'; more.setAttribute('aria-expanded', String(on)); };
        more.onclick = () => { const on = inn.style.display === 'none'; put(OPEN, on ? '1' : ''); fold(on); };
        const phones = j.people30 ? Math.round(j.phones30 / j.people30 * 100) : 0;
        inn.append(rows('Звідки прийшли, за 30 днів', j.sources, SRC), rows('Що відкривали, за 30 днів', j.pages, PAGE),
            el('p', 'vz-hint', `${j.people30 ? `З телефона: ${phones}%. ` : ''}Одна людина за день рахується один раз. Адміністраторів і роботів не рахуємо. Рахуємо з ${j.since.split('-').reverse().join('.')}.`));
        fold(get(OPEN) === '1');
        top.append(h, num, bars, more);
        box.replaceChildren(top, say, inn);
    }
    // load() повертає відповідь /api/admin/visits
    window.drawVisits = (box, load) => {
        css(); box.classList.add('vz');
        const go = async () => {
            let j = null;
            try { j = await load(); } catch (e) { /* немає зв'язку */ }
            if (box.contains(document.activeElement) || box.querySelector('.sel')) { if (j && j.success) return; }
            if (j && j.success) paint(box, j);
            else if (!box.querySelector('.vz-top')) box.replaceChildren(el('p', 'vz-say', 'Не вдалося завантажити відвідувачів. Пробую ще раз щохвилини.'));
        };
        if (!box.firstChild) box.appendChild(el('p', 'vz-say', 'Відвідувачі сайту: завантаження…'));
        clearInterval(box.vz); box.vz = setInterval(() => { if (!document.hidden && box.offsetParent) go(); }, 60000);
        return go();
    };
})();
